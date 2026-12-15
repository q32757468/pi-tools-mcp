import type { Static, TSchema } from "typebox";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type Api = string;
export type JsonValue = string | number | boolean | null | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue };

export interface TextContent {
  type: "text";
  text: string;
}

export interface ImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export interface ModelImageResizeLimits {
  maxWidth?: number;
  maxHeight?: number;
  maxBytes?: number;
  jpegQuality?: number;
}

export interface ConfiguredModel {
  id: string;
  name: string;
  api: Api;
  provider: string;
  baseUrl: string;
  reasoning: boolean;
  input: Array<"text" | "image">;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  contextWindow: number;
  maxTokens: number;
  inputLimits?: {
    images?: {
      resize?: ModelImageResizeLimits;
    };
  };
}

export type Model<_TApi extends Api = Api> = ConfiguredModel;

export interface AgentToolResult<TDetails = unknown> {
  content: Array<TextContent | ImageContent>;
  details: TDetails;
  structuredContent?: unknown;
  isError?: boolean;
  usage?: unknown;
  terminate?: boolean;
}

export type AgentToolUpdateCallback<TDetails = unknown> = (partialResult: AgentToolResult<TDetails>) => void;

export interface AgentTool<TParams extends TSchema = TSchema, TDetails = unknown> {
  name: string;
  label: string;
  description: string;
  parameters: TParams;
  outputSchema?: TSchema;
  prepareArguments?: (args: unknown) => Static<TParams>;
  executionMode?: "sequential" | "parallel";
  execute(
    toolCallId: string,
    params: Static<TParams>,
    signal?: AbortSignal,
    onUpdate?: AgentToolUpdateCallback<TDetails>,
    ctx?: ExtensionToolContext,
  ): Promise<AgentToolResult<TDetails>>;
}

export interface AgentToolCall {
  type: "toolCall";
  id: string;
  name: string;
  arguments: JsonObject;
}

export interface AgentToolCallOutcome<TDetails = unknown> {
  result: AgentToolResult<TDetails>;
  isError: boolean;
}

export interface ToolSourceInfo {
  path: string;
  source: "builtin" | "local" | "package" | "extension" | string;
  scope?: "user" | "project" | "temporary";
  origin?: "package" | "top-level";
  baseDir?: string;
}

export type ToolExposure = "direct" | "model-only" | "codemode" | "deferred" | "hidden";
export type ToolExecutionMode = "sequential" | "parallel";

export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolDefinition<TParams extends TSchema = TSchema, TDetails = unknown, _TState = any> {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: TParams;
  constrainedSampling?: false | Record<string, unknown>;
  renderShell?: "default" | "self";
  prepareArguments?: (args: unknown) => Static<TParams>;
  outputSchema?: TSchema;
  exposure?: ToolExposure;
  namespace?: unknown;
  reachesTools?: (input: Record<string, unknown>) => "all" | readonly string[];
  annotations?: ToolAnnotations;
  defaultActive?: boolean;
  prepareLoadout?: (loadout: unknown) => unknown;
  executionMode?: ToolExecutionMode;
  execute(
    toolCallId: string,
    params: Static<TParams>,
    signal: AbortSignal | undefined,
    onUpdate: AgentToolUpdateCallback<TDetails> | undefined,
    ctx: ExtensionToolContext,
  ): Promise<AgentToolResult<TDetails>>;
  renderCall?: (...args: any[]) => unknown;
  renderResult?: (...args: any[]) => unknown;
}

export interface RegisteredTool {
  definition: ToolDefinition<any, any, any>;
  sourceInfo: ToolSourceInfo;
}

export interface ToolInfo {
  name: string;
  description: string;
  parameters: TSchema;
  outputSchema?: TSchema;
  promptGuidelines?: string[];
  reachesTools?: (input: Record<string, unknown>) => "all" | readonly string[];
  exposure: ToolExposure;
  namespace?: unknown;
  annotations?: ToolAnnotations;
  sourceInfo: ToolSourceInfo;
}

export interface ContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}

export interface ExtensionUIContext {
  select(title: string, options: string[], opts?: Record<string, unknown>): Promise<string | undefined>;
  confirm(title: string, message: string, opts?: Record<string, unknown>): Promise<boolean>;
  input(title: string, placeholder?: string, opts?: Record<string, unknown>): Promise<string | undefined>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  onTerminalInput(handler: (data: string) => unknown): () => void;
  setStatus(key: string, text: string | undefined): void;
  setWorkingMessage(message?: string): void;
  setWorkingVisible(visible: boolean): void;
  setWorkingIndicator(options?: Record<string, unknown>): void;
  setHiddenThinkingLabel(label?: string): void;
  setWidget(key: string, content: unknown, options?: Record<string, unknown>): void;
  setFooter(factory: unknown): void;
  setHeader(factory: unknown): void;
  setTitle(title: string): void;
  custom<T>(_factory: unknown, _options?: Record<string, unknown>): Promise<T>;
  pasteToEditor(text: string): void;
  setEditorText(text: string): void;
  getEditorText(): string;
  editor(title: string, prefill?: string): Promise<string | undefined>;
  addAutocompleteProvider(factory: unknown): void;
  setEditorComponent(factory: unknown): void;
  getEditorComponent(): unknown;
  readonly theme: Record<string, unknown>;
  getAllThemes(): Array<{ name: string; path: string | undefined }>;
  getTheme(name: string): undefined;
  setTheme(theme: unknown): { success: boolean; error?: string };
  getToolsExpanded(): boolean;
  setToolsExpanded(expanded: boolean): void;
}

export interface ExtensionContext {
  ui: ExtensionUIContext;
  mode: "tui" | "rpc" | "json" | "print";
  hasUI: boolean;
  cwd: string;
  model: ConfiguredModel | undefined;
  scopedModels: readonly unknown[];
  thinkingLevel?: ThinkingLevel;
  isIdle(): boolean;
  isProjectTrusted(): boolean;
  signal: AbortSignal | undefined;
  abort(): void;
  hasPendingMessages(): boolean;
  shutdown(): void;
  getContextUsage(): ContextUsage | undefined;
  compact(options?: { onError?: (err: Error) => void }): void;
  getSystemPrompt(): string;
  sessionManager?: unknown;
  modelRegistry?: unknown;
}

export interface ExecuteToolOptions {
  signal?: AbortSignal;
  onUpdate?: AgentToolUpdateCallback;
}

export interface ExtensionToolContext extends ExtensionContext {
  readonly tools: readonly AgentTool[];
  executeTool(name: string, args: unknown, options?: ExecuteToolOptions): Promise<AgentToolCallOutcome>;
}

export interface ExecOptions {
  signal?: AbortSignal;
  timeout?: number;
  cwd?: string;
  env?: Record<string, string | undefined>;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
  killed: boolean;
}

export interface EventBus {
  on(event: string, listener: (data: unknown) => void): () => void;
  emit(event: string, data: unknown): void;
}

export interface SessionStartEvent {
  type: "session_start";
  reason: "startup" | "reload" | "new" | "resume" | "fork";
  previousSessionFile?: string;
}

export interface SessionShutdownEvent {
  type: "session_shutdown";
  reason?: string;
}

export interface ToolCallEvent {
  type: "tool_call";
  toolName: string;
  toolCallId: string;
  parentToolCallId?: string;
  input: Record<string, unknown>;
}

export interface ToolCallEventResult {
  block?: boolean;
  reason?: string;
  input?: Record<string, unknown>;
}

export interface ToolResultEvent {
  type: "tool_result";
  toolName: string;
  toolCallId: string;
  parentToolCallId?: string;
  input: Record<string, unknown>;
  content: Array<TextContent | ImageContent>;
  details: unknown;
  structuredContent?: unknown;
  isError: boolean;
  usage?: unknown;
}

export interface ToolResultEventResult {
  content?: Array<TextContent | ImageContent>;
  details?: unknown;
  structuredContent?: unknown;
  isError?: boolean;
  usage?: unknown;
}

export type ExtensionHandler<TEvent = any, TResult = any> = (
  event: TEvent,
  ctx: ExtensionContext,
) => Promise<TResult | void> | TResult | void;

export interface ExtensionAPI {
  on(event: "session_start", handler: ExtensionHandler<SessionStartEvent>): () => void;
  on(event: "session_shutdown", handler: ExtensionHandler<SessionShutdownEvent>): () => void;
  on(event: "tool_call", handler: ExtensionHandler<ToolCallEvent, ToolCallEventResult>): () => void;
  on(event: "tool_result", handler: ExtensionHandler<ToolResultEvent, ToolResultEventResult>): () => void;
  on(event: string, handler: ExtensionHandler<any, any>): () => void;

  registerTool<TParams extends TSchema = TSchema, TDetails = unknown, TState = any>(
    tool: ToolDefinition<TParams, TDetails, TState>,
  ): void;

  registerCommand(name: string, options: Record<string, unknown>): void;
  registerShortcut(shortcut: string, options: Record<string, unknown>): void;
  registerFlag(name: string, options: Record<string, unknown>): void;
  getFlag(name: string): boolean | string | undefined;
  registerMessageRenderer(customType: string, renderer: unknown): void;
  registerMarkdownTransformer(transformer: unknown, options?: unknown): void;
  registerEntryRenderer(customType: string, renderer: unknown): void;
  registerToolRenderer(resolver: unknown): void;
  sendMessage(message: Record<string, unknown>, options?: Record<string, unknown>): void;
  sendUserMessage(content: unknown, options?: Record<string, unknown>): void;
  appendEntry(customType: string, data?: unknown): void;
  appendUsage(record: Record<string, unknown>): void;
  setSessionName(name: string): void;
  getSessionName(): string | undefined;
  setLabel(entryId: string, label: string | undefined): void;
  exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
  getActiveTools(): string[];
  getAllTools(): ToolInfo[];
  getSettings(): Record<string, unknown>;
  setActiveTools(toolNames: string[]): void;
  getCommands(): unknown[];
  setModel(model: ConfiguredModel): Promise<boolean>;
  getThinkingLevel(): ThinkingLevel;
  setThinkingLevel(level: ThinkingLevel): void;
  registerProvider(...args: unknown[]): void;
  unregisterProvider(name: string): void;
  registerMcpServer(...args: unknown[]): void;
  unregisterMcpServer(name: string): void;
  getMcpServers(): unknown[];
  registerVirtualModel(model: unknown): void;
  unregisterVirtualModel(provider: string, id: string): void;
  events: EventBus;
}

export type ExtensionFactory = (pi: ExtensionAPI) => void | Promise<void>;
