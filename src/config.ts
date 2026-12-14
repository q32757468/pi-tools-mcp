import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** Root directory of the pi-tools-mcp package (works from both src/ and dist/). */
export const PROJECT_ROOT = path.resolve(__dirname, "..");

function readPackageVersion(): string {
  try {
    const pkgPath = path.join(PROJECT_ROOT, "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: unknown };
    if (typeof pkg.version === "string" && pkg.version.trim().length > 0) {
      return pkg.version.trim();
    }
  } catch {
    // Fall back when package.json cannot be read.
  }
  return "0.1.0";
}

/** Package version read dynamically from package.json. */
export const PACKAGE_VERSION = readPackageVersion();

/** User-level persistent data directory (persists across npx runs). */
export function getDefaultUserDataDir(): string {
  return path.join(homedir(), ".pi-tools-mcp");
}

/** Default persistent plugins directory when not overridden by config, env, or CLI flags. */
export function getDefaultPluginsDir(): string {
  return path.join(getDefaultUserDataDir(), "plugins");
}

export interface ImageResizeConfig {
  /** Whether read tool and tool results automatically resize oversized images. Default: true */
  autoResize: boolean;
  /** Maximum image width in pixels. Default: 2000 */
  maxWidth: number;
  /** Maximum image height in pixels. Default: 2000 */
  maxHeight: number;
  /** Maximum base64 payload size in bytes. Default: 4.5 MiB */
  maxBytes: number;
  /** JPEG compression quality (1-100). Default: 80 */
  jpegQuality: number;
}

export interface ModelContextConfig {
  /** Provider ID exposed to tools via ctx.model / PI_PROVIDER. */
  provider: string;
  /** Model ID exposed to tools via ctx.model / PI_MODEL. */
  modelId: string;
  /** Human-readable model name exposed via ctx.model.name. */
  modelName: string;
  /** Context window size in tokens exposed via ctx.model.contextWindow & ctx.getContextUsage(). */
  contextWindow: number;
  /** Max output tokens exposed via ctx.model.maxTokens. */
  maxTokens: number;
  /** Thinking level exposed via ctx.thinkingLevel & PI_REASONING_LEVEL. */
  thinkingLevel: ThinkingLevel;
  /** Whether the configured downstream model accepts image inputs. */
  supportsImages: boolean;
  /** Simulated used tokens reported by ctx.getContextUsage(). */
  simulatedUsedTokens: number;
  /** Image resize profile used when ctx.model.inputLimits.images.resize is consulted. */
  imageResize: ImageResizeConfig;
}

export interface BashToolConfig {
  /** Explicit shell path (e.g. /bin/bash). Omit to use Pi's default shell detection. */
  shellPath?: string;
  /** Optional command prefix prepended to every bash tool invocation. */
  commandPrefix?: string;
  /** Expose PI_* session/model environment variables inside bash/powershell. Default: true */
  exposeSessionEnvironment: boolean;
}

export interface OutputLimitsConfig {
  /**
   * Maximum text lines returned to the MCP client.
   * Note: Pi's built-in tools internally cap at 2000 lines; values below 2000 add an extra
   * MCP-level truncation pass, and community tools also receive this budget via truncation.
   */
  maxLines: number;
  /**
   * Maximum text bytes returned to the MCP client.
   * Note: Pi's built-in tools internally cap at 50KB (51200 bytes); values below 51200 add an
   * extra MCP-level truncation pass.
   */
  maxBytes: number;
}

export interface PluginsConfig {
  /** Run community extensions' tool_call / tool_result hooks around tool execution. Default: true */
  allowToolCallHooks: boolean;
  /** Allow community extensions to override built-in tools by registering the same name. Default: true */
  allowToolOverrides: boolean;
  /** Expose extension tools registered with defaultActive: false (excluding hidden tools). Default: true */
  includeInactiveExtensionTools: boolean;
  /** Optional extra local extension paths in addition to pluginsDir. */
  additionalExtensionPaths: string[];
}

export interface HttpServerConfig {
  /** Hostname to bind when running with --http. Default: 127.0.0.1 */
  host: string;
  /** Port to listen on when running with --http. Default: 3000 */
  port: number;
  /** Streamable HTTP endpoint path. Default: /mcp */
  path: string;
  /** When true, handle each POST request statelessly without mcp-session-id tracking. Default: false */
  stateless: boolean;
  /** Optional allowed Host headers for DNS rebinding protection when binding non-localhost interfaces. */
  allowedHosts?: string[];
}

export interface PiMcpConfig {
  /** Working directory for built-in tools and extension ctx.cwd. */
  cwd: string;
  /** Dedicated directory where community plugins (npm, git, extensions) are stored and loaded from. */
  pluginsDir: string;
  /** Model/context metadata injected into built-in tools and extension contexts. */
  modelContext: ModelContextConfig;
  /** Shell tool settings. */
  bash: BashToolConfig;
  /** Output truncation thresholds. */
  outputLimits: OutputLimitsConfig;
  /** Community plugin runtime options. */
  plugins: PluginsConfig;
  /** HTTP transport settings. */
  http: HttpServerConfig;
}

export type PartialPiMcpConfig = {
  cwd?: string;
  pluginsDir?: string;
  modelContext?: Partial<Omit<ModelContextConfig, "imageResize">> & {
    imageResize?: Partial<ImageResizeConfig>;
  };
  bash?: Partial<BashToolConfig>;
  outputLimits?: Partial<OutputLimitsConfig>;
  plugins?: Partial<PluginsConfig>;
  http?: Partial<HttpServerConfig>;
};

export interface LoadConfigOptions {
  configPath?: string;
  cwd?: string;
  pluginsDir?: string;
  httpHost?: string;
  httpPort?: number;
  httpPath?: string;
  stateless?: boolean;
}

export interface LoadedConfig {
  config: PiMcpConfig;
  configPath?: string;
}

const VALID_THINKING_LEVELS: ReadonlySet<ThinkingLevel> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export function createDefaultConfig(baseDir?: string): PiMcpConfig {
  return {
    cwd: process.cwd(),
    pluginsDir: baseDir ? path.resolve(baseDir, "plugins") : getDefaultPluginsDir(),
    modelContext: {
      provider: "configured",
      modelId: "configured-default",
      modelName: "Configured Model",
      contextWindow: 200_000,
      maxTokens: 16_384,
      thinkingLevel: "medium",
      supportsImages: true,
      simulatedUsedTokens: 0,
      imageResize: {
        autoResize: true,
        maxWidth: 2000,
        maxHeight: 2000,
        maxBytes: Math.floor(4.5 * 1024 * 1024),
        jpegQuality: 80,
      },
    },
    bash: {
      exposeSessionEnvironment: true,
    },
    outputLimits: {
      maxLines: DEFAULT_MAX_LINES,
      maxBytes: DEFAULT_MAX_BYTES,
    },
    plugins: {
      allowToolCallHooks: true,
      allowToolOverrides: true,
      includeInactiveExtensionTools: true,
      additionalExtensionPaths: [],
    },
    http: {
      host: "127.0.0.1",
      port: 3000,
      path: "/mcp",
      stateless: false,
    },
  };
}

function asPositiveInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : fallback;
}

function asNonNegativeInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : fallback;
}

export function resolveMaybeRelative(targetPath: string, baseDir: string): string {
  if (targetPath === "~") {
    return path.resolve(homedir());
  }
  if (targetPath.startsWith("~/") || targetPath.startsWith("~\\")) {
    return path.resolve(homedir(), targetPath.slice(2));
  }
  return path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(baseDir, targetPath);
}

export function resolveConfigFilePath(explicitPath?: string): string | undefined {
  const candidate = explicitPath ?? process.env.PI_MCP_CONFIG;
  if (candidate) {
    const resolved = resolveMaybeRelative(candidate, process.cwd());
    if (!existsSync(resolved)) {
      throw new Error(`Config file not found: ${resolved}`);
    }
    return resolved;
  }

  const cwdDefault = path.resolve(process.cwd(), "pi-mcp.config.json");
  if (existsSync(cwdDefault)) {
    return cwdDefault;
  }

  const userDefault = path.join(getDefaultUserDataDir(), "pi-mcp.config.json");
  if (existsSync(userDefault)) {
    return userDefault;
  }

  const projectDefault = path.resolve(PROJECT_ROOT, "pi-mcp.config.json");
  if (existsSync(projectDefault)) {
    return projectDefault;
  }

  return undefined;
}

export function loadConfig(options: LoadConfigOptions = {}): LoadedConfig {
  const configPath = resolveConfigFilePath(options.configPath);
  const configBaseDir = configPath ? path.dirname(configPath) : process.cwd();
  const defaults = createDefaultConfig();

  let raw: PartialPiMcpConfig = {};
  if (configPath) {
    const content = readFileSync(configPath, "utf-8");
    const parsed = JSON.parse(content) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error(`Invalid config JSON object in ${configPath}`);
    }
    raw = parsed as PartialPiMcpConfig;
  }

  const rawModel = raw.modelContext ?? {};
  const rawResize = rawModel.imageResize ?? {};
  const rawBash = raw.bash ?? {};
  const rawLimits = raw.outputLimits ?? {};
  const rawPlugins = raw.plugins ?? {};
  const rawHttp = raw.http ?? {};

  const configuredCwd = options.cwd ?? process.env.PI_MCP_CWD ?? raw.cwd;
  const resolvedCwd = configuredCwd
    ? resolveMaybeRelative(configuredCwd, options.cwd || process.env.PI_MCP_CWD ? process.cwd() : configBaseDir)
    : defaults.cwd;

  const configuredPluginsDir = options.pluginsDir ?? process.env.PI_MCP_PLUGINS_DIR ?? raw.pluginsDir;
  const resolvedPluginsDir = configuredPluginsDir
    ? resolveMaybeRelative(
        configuredPluginsDir,
        options.pluginsDir || process.env.PI_MCP_PLUGINS_DIR ? process.cwd() : configBaseDir,
      )
    : defaults.pluginsDir;

  const thinkingLevel =
    typeof rawModel.thinkingLevel === "string" && VALID_THINKING_LEVELS.has(rawModel.thinkingLevel)
      ? rawModel.thinkingLevel
      : defaults.modelContext.thinkingLevel;

  const additionalExtensionPaths = Array.isArray(rawPlugins.additionalExtensionPaths)
    ? rawPlugins.additionalExtensionPaths
        .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
        .map((entry) => resolveMaybeRelative(entry.trim(), configBaseDir))
    : defaults.plugins.additionalExtensionPaths;

  const httpPath = options.httpPath ?? (typeof rawHttp.path === "string" && rawHttp.path ? rawHttp.path : defaults.http.path);
  const normalizedHttpPath = httpPath.startsWith("/") ? httpPath : `/${httpPath}`;

  const config: PiMcpConfig = {
    cwd: resolvedCwd,
    pluginsDir: resolvedPluginsDir,
    modelContext: {
      provider:
        typeof rawModel.provider === "string" && rawModel.provider.trim().length > 0
          ? rawModel.provider.trim()
          : defaults.modelContext.provider,
      modelId:
        typeof rawModel.modelId === "string" && rawModel.modelId.trim().length > 0
          ? rawModel.modelId.trim()
          : defaults.modelContext.modelId,
      modelName:
        typeof rawModel.modelName === "string" && rawModel.modelName.trim().length > 0
          ? rawModel.modelName.trim()
          : defaults.modelContext.modelName,
      contextWindow: asPositiveInt(rawModel.contextWindow, defaults.modelContext.contextWindow),
      maxTokens: asPositiveInt(rawModel.maxTokens, defaults.modelContext.maxTokens),
      thinkingLevel,
      supportsImages:
        typeof rawModel.supportsImages === "boolean"
          ? rawModel.supportsImages
          : defaults.modelContext.supportsImages,
      simulatedUsedTokens: asNonNegativeInt(
        rawModel.simulatedUsedTokens,
        defaults.modelContext.simulatedUsedTokens,
      ),
      imageResize: {
        autoResize:
          typeof rawResize.autoResize === "boolean"
            ? rawResize.autoResize
            : defaults.modelContext.imageResize.autoResize,
        maxWidth: asPositiveInt(rawResize.maxWidth, defaults.modelContext.imageResize.maxWidth),
        maxHeight: asPositiveInt(rawResize.maxHeight, defaults.modelContext.imageResize.maxHeight),
        maxBytes: asPositiveInt(rawResize.maxBytes, defaults.modelContext.imageResize.maxBytes),
        jpegQuality: Math.min(
          100,
          Math.max(1, asPositiveInt(rawResize.jpegQuality, defaults.modelContext.imageResize.jpegQuality)),
        ),
      },
    },
    bash: {
      shellPath: typeof rawBash.shellPath === "string" && rawBash.shellPath.trim() ? rawBash.shellPath.trim() : undefined,
      commandPrefix:
        typeof rawBash.commandPrefix === "string" && rawBash.commandPrefix.length > 0
          ? rawBash.commandPrefix
          : undefined,
      exposeSessionEnvironment:
        typeof rawBash.exposeSessionEnvironment === "boolean"
          ? rawBash.exposeSessionEnvironment
          : defaults.bash.exposeSessionEnvironment,
    },
    outputLimits: {
      maxLines: asPositiveInt(rawLimits.maxLines, defaults.outputLimits.maxLines),
      maxBytes: asPositiveInt(rawLimits.maxBytes, defaults.outputLimits.maxBytes),
    },
    plugins: {
      allowToolCallHooks:
        typeof rawPlugins.allowToolCallHooks === "boolean"
          ? rawPlugins.allowToolCallHooks
          : defaults.plugins.allowToolCallHooks,
      allowToolOverrides:
        typeof rawPlugins.allowToolOverrides === "boolean"
          ? rawPlugins.allowToolOverrides
          : defaults.plugins.allowToolOverrides,
      includeInactiveExtensionTools:
        typeof rawPlugins.includeInactiveExtensionTools === "boolean"
          ? rawPlugins.includeInactiveExtensionTools
          : defaults.plugins.includeInactiveExtensionTools,
      additionalExtensionPaths,
    },
    http: {
      host:
        options.httpHost ??
        (typeof rawHttp.host === "string" && rawHttp.host.trim() ? rawHttp.host.trim() : defaults.http.host),
      port: options.httpPort ?? asPositiveInt(rawHttp.port, defaults.http.port),
      path: normalizedHttpPath,
      stateless:
        options.stateless ?? (typeof rawHttp.stateless === "boolean" ? rawHttp.stateless : defaults.http.stateless),
      allowedHosts: Array.isArray(rawHttp.allowedHosts)
        ? rawHttp.allowedHosts.filter((h): h is string => typeof h === "string" && h.trim().length > 0)
        : undefined,
    },
  };

  return { config, configPath };
}

export function writeDefaultConfigFile(targetPath: string): void {
  const defaults = createDefaultConfig();
  const serializable: PartialPiMcpConfig = {
    pluginsDir: "~/.pi-tools-mcp/plugins",
    modelContext: defaults.modelContext,
    bash: {
      exposeSessionEnvironment: defaults.bash.exposeSessionEnvironment,
    },
    outputLimits: defaults.outputLimits,
    plugins: {
      allowToolCallHooks: defaults.plugins.allowToolCallHooks,
      allowToolOverrides: defaults.plugins.allowToolOverrides,
      includeInactiveExtensionTools: defaults.plugins.includeInactiveExtensionTools,
      additionalExtensionPaths: [],
    },
    http: {
      host: defaults.http.host,
      port: defaults.http.port,
      path: defaults.http.path,
      stateless: defaults.http.stateless,
    },
  };
  mkdirSync(path.dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, `${JSON.stringify(serializable, null, 2)}\n`, "utf-8");
}
