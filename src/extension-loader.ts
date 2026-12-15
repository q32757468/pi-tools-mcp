import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { createEventBus } from "./compat/pi-coding-agent.js";
import {
  extractPackageSource,
  readPluginSettings,
  resolvePackageInstalledPath,
} from "./package-store.js";
import { createSyntheticSourceInfo } from "./tools/tool-wrapper.js";
import type {
  ConfiguredModel,
  ContextUsage,
  EventBus,
  ExecOptions,
  ExecResult,
  ExecuteToolOptions,
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
  ExtensionHandler,
  ExtensionToolContext,
  ExtensionUIContext,
  RegisteredTool,
  ThinkingLevel,
  ToolCallEvent,
  ToolCallEventResult,
  ToolDefinition,
  ToolInfo,
  ToolResultEvent,
  ToolResultEventResult,
  ToolSourceInfo,
} from "./types.js";

export interface DiscoveredExtension {
  entryPath: string;
  sourceInfo: ToolSourceInfo;
}

export interface LoadedExtension {
  path: string;
  sourceInfo: ToolSourceInfo;
  handlers: Map<string, ExtensionHandler[]>;
  tools: RegisteredTool[];
}

export interface ExtensionLoadDiagnostic {
  path: string;
  error: string;
}

export interface ExtensionLoadWarning {
  path: string;
  warning: string;
}

export interface LoadExtensionsResult {
  extensions: LoadedExtension[];
  errors: ExtensionLoadDiagnostic[];
  warnings: ExtensionLoadWarning[];
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveLocalModule(relativeNoExt: string): string {
  const jsCandidate = path.join(__dirname, `${relativeNoExt}.js`);
  if (existsSync(jsCandidate)) {
    return jsCandidate;
  }
  const tsCandidate = path.join(__dirname, `${relativeNoExt}.ts`);
  if (existsSync(tsCandidate)) {
    return tsCandidate;
  }
  return jsCandidate;
}

let cachedAliases: Record<string, string> | undefined;

function getExtensionModuleAliases(): Record<string, string> {
  if (cachedAliases) {
    return cachedAliases;
  }

  const piCodingAgentEntry = resolveLocalModule("compat/pi-coding-agent");
  const piAiEntry = resolveLocalModule("compat/pi-ai");
  const piAgentCoreEntry = resolveLocalModule("compat/pi-agent-core");
  const piTuiEntry = resolveLocalModule("compat/pi-tui");
  const typeboxEntry = fileURLToPath(import.meta.resolve("typebox"));
  const typeboxCompileEntry = fileURLToPath(import.meta.resolve("typebox/compile"));
  const typeboxValueEntry = fileURLToPath(import.meta.resolve("typebox/value"));

  cachedAliases = {
    "@earendil-works/pi-coding-agent": piCodingAgentEntry,
    "@mariozechner/pi-coding-agent": piCodingAgentEntry,
    "@earendil-works/pi-ai": piAiEntry,
    "@earendil-works/pi-ai/compat": piAiEntry,
    "@mariozechner/pi-ai": piAiEntry,
    "@mariozechner/pi-ai/compat": piAiEntry,
    "@earendil-works/pi-agent-core": piAgentCoreEntry,
    "@mariozechner/pi-agent-core": piAgentCoreEntry,
    "@earendil-works/pi-tui": piTuiEntry,
    "@mariozechner/pi-tui": piTuiEntry,
    typebox: typeboxEntry,
    "typebox/compile": typeboxCompileEntry,
    "typebox/value": typeboxValueEntry,
    "@sinclair/typebox": typeboxEntry,
    "@sinclair/typebox/compile": typeboxCompileEntry,
    "@sinclair/typebox/value": typeboxValueEntry,
  };
  return cachedAliases;
}

function isExtensionScriptFile(fileName: string): boolean {
  return (fileName.endsWith(".ts") || fileName.endsWith(".js") || fileName.endsWith(".mjs")) && !fileName.endsWith(".d.ts");
}

function readPiManifestExtensions(packageDir: string): string[] | undefined {
  const pkgJsonPath = path.join(packageDir, "package.json");
  if (!existsSync(pkgJsonPath)) {
    return undefined;
  }
  try {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf-8")) as {
      pi?: { extensions?: unknown };
      main?: unknown;
    };
    const declared = pkg.pi?.extensions;
    if (typeof declared === "string") {
      return [path.resolve(packageDir, declared)];
    }
    if (Array.isArray(declared)) {
      return declared
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((rel) => path.resolve(packageDir, rel));
    }
  } catch {
    // Ignore malformed package.json here; loader will surface issues if entry fails.
  }
  return undefined;
}

function collectFromDirectory(
  dirPath: string,
  sourceKind: ToolSourceInfo["source"],
  origin: ToolSourceInfo["origin"],
  baseDir: string,
  out: DiscoveredExtension[],
): void {
  if (!existsSync(dirPath)) return;

  const manifestEntries = readPiManifestExtensions(dirPath);
  if (manifestEntries) {
    for (const entry of manifestEntries) {
      if (existsSync(entry)) {
        out.push({
          entryPath: entry,
          sourceInfo: createSyntheticSourceInfo(entry, { source: sourceKind, origin, baseDir }),
        });
      }
    }
    return;
  }

  for (const indexFile of ["index.ts", "index.js", "index.mjs"]) {
    const idxPath = path.join(dirPath, indexFile);
    if (existsSync(idxPath)) {
      out.push({
        entryPath: idxPath,
        sourceInfo: createSyntheticSourceInfo(idxPath, { source: sourceKind, origin, baseDir }),
      });
      return;
    }
  }

  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") {
      continue;
    }
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isFile() && isExtensionScriptFile(entry.name)) {
      out.push({
        entryPath: fullPath,
        sourceInfo: createSyntheticSourceInfo(fullPath, { source: sourceKind, origin, baseDir }),
      });
    } else if (entry.isDirectory()) {
      collectFromPath(fullPath, sourceKind, origin, dirPath, out);
    }
  }
}

function collectFromPath(
  targetPath: string,
  sourceKind: ToolSourceInfo["source"],
  origin: ToolSourceInfo["origin"],
  baseDir: string,
  out: DiscoveredExtension[],
): void {
  if (!existsSync(targetPath)) return;
  const st = statSync(targetPath);
  if (st.isFile()) {
    out.push({
      entryPath: targetPath,
      sourceInfo: createSyntheticSourceInfo(targetPath, { source: sourceKind, origin, baseDir }),
    });
    return;
  }
  if (!st.isDirectory()) return;

  const manifestEntries = readPiManifestExtensions(targetPath);
  if (manifestEntries) {
    for (const entry of manifestEntries) {
      if (existsSync(entry)) {
        out.push({
          entryPath: entry,
          sourceInfo: createSyntheticSourceInfo(entry, { source: sourceKind, origin, baseDir }),
        });
      }
    }
    return;
  }

  for (const indexFile of ["index.ts", "index.js", "index.mjs"]) {
    const idxPath = path.join(targetPath, indexFile);
    if (existsSync(idxPath)) {
      out.push({
        entryPath: idxPath,
        sourceInfo: createSyntheticSourceInfo(idxPath, { source: sourceKind, origin, baseDir }),
      });
      return;
    }
  }

  // Also check `extensions/` subdirectory for package-style layouts without `pi.extensions` manifest.
  const nestedExtDir = path.join(targetPath, "extensions");
  if (existsSync(nestedExtDir) && statSync(nestedExtDir).isDirectory()) {
    collectFromDirectory(nestedExtDir, sourceKind, origin, targetPath, out);
  }
}

function canonicalKey(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

/** Discover extension entrypoints across `pluginsDir/extensions`, `settings.json`, and configured extra paths. */
export function discoverExtensionEntries(
  cwd: string,
  pluginsDir: string,
  additionalPaths: string[] = [],
): DiscoveredExtension[] {
  const rawList: DiscoveredExtension[] = [];
  const resolvedPluginsDir = path.resolve(pluginsDir);

  // 1. Local extensions inside `<pluginsDir>/extensions`
  const extensionsDir = path.join(resolvedPluginsDir, "extensions");
  if (existsSync(extensionsDir)) {
    for (const entry of readdirSync(extensionsDir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") {
        continue;
      }
      const entryPath = path.join(extensionsDir, entry.name);
      if (entry.isFile() && isExtensionScriptFile(entry.name)) {
        rawList.push({
          entryPath,
          sourceInfo: createSyntheticSourceInfo(entryPath, { source: "local", scope: "user", baseDir: extensionsDir }),
        });
      } else if (entry.isDirectory()) {
        collectFromPath(entryPath, "local", "top-level", extensionsDir, rawList);
      }
    }
  }

  // 2. Packages & extensions declared in `<pluginsDir>/settings.json`
  const settings = readPluginSettings(resolvedPluginsDir);
  if (Array.isArray(settings.packages)) {
    for (const pkgEntry of settings.packages) {
      const source = extractPackageSource(pkgEntry);
      if (!source) continue;
      const installedPath = resolvePackageInstalledPath(source, cwd, resolvedPluginsDir);
      if (installedPath) {
        collectFromPath(installedPath, "package", "package", resolvedPluginsDir, rawList);
      }
    }
  }
  if (Array.isArray(settings.extensions)) {
    for (const extPath of settings.extensions) {
      if (typeof extPath !== "string" || !extPath.trim()) continue;
      const resolved = path.isAbsolute(extPath) ? extPath : path.resolve(resolvedPluginsDir, extPath);
      collectFromPath(resolved, "local", "top-level", resolvedPluginsDir, rawList);
    }
  }

  // 3. Explicit paths from pi-mcp config `plugins.additionalExtensionPaths`
  for (const extraPath of additionalPaths) {
    if (!extraPath.trim()) continue;
    const resolved = path.isAbsolute(extraPath) ? extraPath : path.resolve(cwd, extraPath);
    if (!existsSync(resolved)) {
      rawList.push({
        entryPath: resolved,
        sourceInfo: createSyntheticSourceInfo(resolved, { source: "local", origin: "top-level", baseDir: cwd }),
      });
      continue;
    }
    const st = statSync(resolved);
    if (st.isDirectory()) {
      const prevCount = rawList.length;
      collectFromPath(resolved, "local", "top-level", cwd, rawList);
      // If a directory contains loose `.ts`/`.js` files directly rather than index/manifest, load them too.
      if (rawList.length === prevCount) {
        collectFromDirectory(resolved, "local", "top-level", cwd, rawList);
      }
    } else {
      collectFromPath(resolved, "local", "top-level", cwd, rawList);
    }
  }

  const deduped: DiscoveredExtension[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    const key = canonicalKey(item.entryPath);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return deduped;
}

function runExtensionExec(command: string, args: string[], defaultCwd: string, options?: ExecOptions): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options?.cwd || defaultCwd,
      env: options?.env ? { ...process.env, ...options.env } : process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let killed = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      options?.signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      killed = true;
      child.kill("SIGKILL");
    };

    if (options?.signal?.aborted) {
      killed = true;
      child.kill("SIGKILL");
    } else {
      options?.signal?.addEventListener("abort", onAbort, { once: true });
    }

    if (options?.timeout && options.timeout > 0) {
      timer = setTimeout(() => {
        killed = true;
        child.kill("SIGKILL");
      }, options.timeout);
      timer.unref();
    }

    child.stdout?.on("data", (d: Buffer) => stdoutChunks.push(d));
    child.stderr?.on("data", (d: Buffer) => stderrChunks.push(d));

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
        stderr: Buffer.concat(stderrChunks).toString("utf-8"),
        code: code ?? (killed ? 137 : 0),
        killed,
      });
    });
  });
}

export function createNoOpUIContext(): ExtensionUIContext {
  const noop = () => {};
  return {
    select: async () => undefined,
    confirm: async () => false,
    input: async () => undefined,
    notify: (message, type = "info") => {
      console.error(`[pi-plugin:${type}] ${message}`);
    },
    onTerminalInput: () => noop,
    setStatus: noop,
    setWorkingMessage: noop,
    setWorkingVisible: noop,
    setWorkingIndicator: noop,
    setHiddenThinkingLabel: noop,
    setWidget: noop,
    setFooter: noop,
    setHeader: noop,
    setTitle: noop,
    custom: async () => {
      throw new Error("Interactive custom UI components are not available in headless MCP mode");
    },
    pasteToEditor: noop,
    setEditorText: noop,
    getEditorText: () => "",
    editor: async () => undefined,
    addAutocompleteProvider: noop,
    setEditorComponent: noop,
    getEditorComponent: () => undefined,
    theme: {},
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "Themes are not available in headless MCP mode" }),
    getToolsExpanded: () => false,
    setToolsExpanded: noop,
  };
}

export interface ExtensionCoreBindings {
  getSettings: () => Record<string, unknown>;
  getActiveTools: () => string[];
  setActiveTools: (toolNames: string[]) => void;
  getAllTools: () => ToolInfo[];
  getModel: () => ConfiguredModel | undefined;
  setModel: (model: ConfiguredModel) => Promise<boolean>;
  getThinkingLevel: () => ThinkingLevel;
  setThinkingLevel: (level: ThinkingLevel) => void;
  getContextUsage: () => ContextUsage | undefined;
  executeTool: (
    callerId: string,
    name: string,
    args: unknown,
    options?: ExecuteToolOptions,
  ) => Promise<import("./types.js").AgentToolCallOutcome>;
  getCallableTools: () => readonly import("./types.js").AgentTool[];
  onRegisterError?: (err: { extensionPath: string; event: string; error: string }) => void;
}

/**
 * Lightweight tool-focused ExtensionRunner managing discovered tool extensions
 * and event hooks without requiring Pi's TUI, LLM SDKs, or full session engine.
 */
export class ToolExtensionRunner {
  readonly extensions: LoadedExtension[];
  readonly cwd: string;
  private bindings?: ExtensionCoreBindings;
  private uiContext: ExtensionUIContext = createNoOpUIContext();
  private errorListeners = new Set<(err: { extensionPath: string; event: string; error: string }) => void>();
  private invalidated = false;

  constructor(extensions: LoadedExtension[], cwd: string) {
    this.extensions = extensions;
    this.cwd = cwd;
  }

  bindCore(bindings: ExtensionCoreBindings): void {
    this.bindings = bindings;
  }

  setUIContext(ui: ExtensionUIContext): void {
    this.uiContext = ui;
  }

  getUIContext(): ExtensionUIContext {
    return this.uiContext;
  }

  onError(listener: (err: { extensionPath: string; event: string; error: string }) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  getAllRegisteredTools(): RegisteredTool[] {
    const tools: RegisteredTool[] = [];
    for (const ext of this.extensions) {
      tools.push(...ext.tools);
    }
    return tools;
  }

  hasHandlers(eventName: string): boolean {
    return this.extensions.some((ext) => (ext.handlers.get(eventName)?.length ?? 0) > 0);
  }

  createContext(): ExtensionContext {
    return {
      ui: this.uiContext,
      mode: "print",
      hasUI: false,
      cwd: this.cwd,
      model: this.bindings?.getModel(),
      scopedModels: [],
      thinkingLevel: this.bindings?.getThinkingLevel() ?? "medium",
      isIdle: () => true,
      isProjectTrusted: () => true,
      signal: undefined,
      abort: () => {},
      hasPendingMessages: () => false,
      shutdown: () => {},
      getContextUsage: () => this.bindings?.getContextUsage(),
      compact: (options) => {
        options?.onError?.(new Error("Compaction is not available in standalone MCP mode"));
      },
      getSystemPrompt: () => "",
    };
  }

  createToolContext(toolCallId: string, _signal?: AbortSignal): ExtensionToolContext {
    const base = this.createContext();
    const bindings = this.bindings;
    return {
      ...base,
      get tools() {
        return bindings?.getCallableTools() ?? ([] as readonly import("./types.js").AgentTool[]);
      },
      executeTool: async (name: string, args: unknown, options?: ExecuteToolOptions) => {
        if (!bindings) {
          throw new Error("Extension runner has not been bound to runtime");
        }
        return bindings.executeTool(toolCallId, name, args, options);
      },
    };
  }

  private reportError(extensionPath: string, event: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    for (const listener of this.errorListeners) {
      listener({ extensionPath, event, error: message });
    }
  }

  async emit(event: { type: string; [key: string]: unknown }): Promise<void> {
    if (this.invalidated) return;
    const ctx = this.createContext();
    for (const ext of this.extensions) {
      const handlers = ext.handlers.get(event.type);
      if (!handlers || handlers.length === 0) continue;
      for (const handler of [...handlers]) {
        try {
          await handler(event, ctx);
        } catch (err) {
          this.reportError(ext.path, event.type, err);
        }
      }
    }
  }

  async emitToolCall(event: ToolCallEvent): Promise<ToolCallEventResult | undefined> {
    if (this.invalidated) return undefined;
    const ctx = this.createContext();
    let currentEvent: ToolCallEvent = event;
    let updatedInput: Record<string, unknown> | undefined;

    for (const ext of this.extensions) {
      const handlers = ext.handlers.get("tool_call");
      if (!handlers || handlers.length === 0) continue;
      for (const handler of [...handlers]) {
        try {
          const res = (await handler(currentEvent, ctx)) as ToolCallEventResult | void;
          if (!res) continue;
          if (res.block) {
            return { block: true, reason: res.reason };
          }
          if (res.input) {
            updatedInput = res.input;
            currentEvent = { ...currentEvent, input: res.input };
          }
        } catch (err) {
          this.reportError(ext.path, "tool_call", err);
          return {
            block: true,
            reason: `Extension tool_call hook failed: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
    }

    return updatedInput ? { input: updatedInput } : undefined;
  }

  async emitToolResult(event: ToolResultEvent): Promise<ToolResultEventResult | undefined> {
    if (this.invalidated) return undefined;
    const ctx = this.createContext();
    let currentEvent: ToolResultEvent = event;
    let finalOverride: ToolResultEventResult | undefined;

    for (const ext of this.extensions) {
      const handlers = ext.handlers.get("tool_result");
      if (!handlers || handlers.length === 0) continue;
      for (const handler of [...handlers]) {
        try {
          const res = (await handler(currentEvent, ctx)) as ToolResultEventResult | void;
          if (!res) continue;
          finalOverride = { ...(finalOverride ?? {}), ...res };
          currentEvent = {
            ...currentEvent,
            ...(res.content !== undefined ? { content: res.content } : {}),
            ...(res.details !== undefined ? { details: res.details } : {}),
            ...(res.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {}),
            ...(res.isError !== undefined ? { isError: res.isError } : {}),
            ...(res.usage !== undefined ? { usage: res.usage } : {}),
          };
        } catch (err) {
          this.reportError(ext.path, "tool_result", err);
        }
      }
    }

    return finalOverride;
  }

  invalidate(_reason?: string): void {
    this.invalidated = true;
  }
}

/**
 * Discover and load Pi tool extensions using `jiti` with compatibility aliases
 * for `@earendil-works/*`, `@mariozechner/*`, `typebox`, and `@sinclair/typebox`.
 */
export async function loadToolExtensions(options: {
  cwd: string;
  pluginsDir: string;
  additionalExtensionPaths?: string[];
  getBindings: () => ExtensionCoreBindings | undefined;
}): Promise<LoadExtensionsResult> {
  const discovered = discoverExtensionEntries(
    options.cwd,
    options.pluginsDir,
    options.additionalExtensionPaths ?? [],
  );

  const extensions: LoadedExtension[] = [];
  const errors: ExtensionLoadDiagnostic[] = [];
  const warnings: ExtensionLoadWarning[] = [];

  if (discovered.length === 0) {
    return { extensions, errors, warnings };
  }

  const eventBus: EventBus = createEventBus();
  const jiti = createJiti(import.meta.url, {
    alias: getExtensionModuleAliases(),
    moduleCache: false,
    interopDefault: true,
  });

  for (const item of discovered) {
    const extRecord: LoadedExtension = {
      path: item.entryPath,
      sourceInfo: item.sourceInfo,
      handlers: new Map(),
      tools: [],
    };

    const flagValues = new Map<string, boolean | string>();
    let sessionName: string | undefined;

    const api: ExtensionAPI = {
      on(event: string, handler: ExtensionHandler<any, any>) {
        const list = extRecord.handlers.get(event) ?? [];
        list.push(handler);
        extRecord.handlers.set(event, list);
        return () => {
          const cur = extRecord.handlers.get(event);
          if (!cur) return;
          const idx = cur.indexOf(handler);
          if (idx !== -1) cur.splice(idx, 1);
        };
      },
      registerTool(tool: ToolDefinition<any, any, any>) {
        if (!tool || typeof tool.name !== "string" || typeof tool.execute !== "function") {
          throw new Error(`Invalid tool definition registered by ${item.entryPath}`);
        }
        extRecord.tools.push({
          definition: tool,
          sourceInfo: item.sourceInfo,
        });
      },
      registerCommand() {},
      registerShortcut() {},
      registerFlag(name: string, flagOpts: { default?: boolean | string }) {
        if (flagOpts && flagOpts.default !== undefined && !flagValues.has(name)) {
          flagValues.set(name, flagOpts.default);
        }
      },
      getFlag(name: string) {
        return flagValues.get(name);
      },
      registerMessageRenderer() {},
      registerMarkdownTransformer() {},
      registerEntryRenderer() {},
      registerToolRenderer() {},
      sendMessage(message: Record<string, unknown>) {
        console.error(
          `[pi-tools-mcp] Extension sendMessage("${String(message.customType ?? "")}") ignored in tool-only MCP mode`,
        );
      },
      sendUserMessage() {
        console.error("[pi-tools-mcp] Extension sendUserMessage() ignored in tool-only MCP mode");
      },
      appendEntry() {},
      appendUsage() {},
      setSessionName(name: string) {
        sessionName = name;
      },
      getSessionName() {
        return sessionName;
      },
      setLabel() {},
      exec(command: string, args: string[], execOpts?: ExecOptions) {
        return runExtensionExec(command, args, options.cwd, execOpts);
      },
      getActiveTools: () => options.getBindings()?.getActiveTools() ?? [],
      getAllTools: () => options.getBindings()?.getAllTools() ?? [],
      getSettings: () => options.getBindings()?.getSettings() ?? {},
      setActiveTools: (toolNames: string[]) => options.getBindings()?.setActiveTools(toolNames),
      getCommands: () => [],
      setModel: async (model) => options.getBindings()?.setModel(model) ?? false,
      getThinkingLevel: () => options.getBindings()?.getThinkingLevel() ?? "medium",
      setThinkingLevel: (level) => options.getBindings()?.setThinkingLevel(level),
      registerProvider: () => {
        warnings.push({
          path: item.entryPath,
          warning: "pi.registerProvider() is ignored in tool-only MCP mode",
        });
      },
      unregisterProvider: () => {},
      registerMcpServer: () => {
        warnings.push({
          path: item.entryPath,
          warning: "pi.registerMcpServer() is ignored in standalone tool-only MCP mode",
        });
      },
      unregisterMcpServer: () => {},
      getMcpServers: () => [],
      registerVirtualModel: () => {},
      unregisterVirtualModel: () => {},
      events: eventBus,
    };

    try {
      const loaded = await jiti.import<ExtensionFactory | { default?: ExtensionFactory }>(item.entryPath);
      const factory =
        typeof loaded === "function"
          ? loaded
          : typeof loaded?.default === "function"
            ? loaded.default
            : undefined;

      if (!factory) {
        errors.push({
          path: item.entryPath,
          error: "Extension module must export a default function (pi: ExtensionAPI) => void",
        });
        continue;
      }

      await factory(api);
      extensions.push(extRecord);
    } catch (err) {
      errors.push({
        path: item.entryPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { extensions, errors, warnings };
}
