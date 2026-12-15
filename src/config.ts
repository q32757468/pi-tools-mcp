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
  $schema?: string;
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

export interface ConfigValidationResult {
  valid: boolean;
  configPath?: string;
  errors: string[];
  warnings: string[];
}

export interface WriteDefaultConfigOptions {
  /** Overwrite the target file if it already exists. Default: false */
  force?: boolean;
}

const THINKING_LEVEL_VALUES: ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** Public URL of the published JSON Schema for pi-mcp.config.json. */
export const CONFIG_SCHEMA_URL =
  "https://raw.githubusercontent.com/q32757468/pi-tools-mcp/main/pi-mcp.config.schema.json";

/** JSON Schema (Draft 2020-12) describing all supported pi-mcp.config.json fields. */
export const CONFIG_JSON_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: CONFIG_SCHEMA_URL,
  title: "pi-tools-mcp Configuration",
  description:
    "Configuration file for pi-tools-mcp (pi-mcp.config.json). Lookup order: --config / PI_MCP_CONFIG -> ./pi-mcp.config.json -> ~/.pi-tools-mcp/pi-mcp.config.json -> built-in defaults.",
  type: "object",
  additionalProperties: false,
  properties: {
    $schema: {
      type: "string",
      description: "Optional JSON Schema reference for editor validation and autocomplete.",
    },
    cwd: {
      type: "string",
      description:
        "Default workspace directory for built-in tools and extension ctx.cwd. Overridden by --cwd or PI_MCP_CWD. Defaults to process.cwd().",
    },
    pluginsDir: {
      type: "string",
      default: "~/.pi-tools-mcp/plugins",
      description:
        "Dedicated directory where community plugins (npm, git, extensions) are stored and loaded from. Overridden by --plugins-dir or PI_MCP_PLUGINS_DIR.",
    },
    modelContext: {
      type: "object",
      additionalProperties: false,
      description:
        "Synthetic model/context metadata passed to read image processing, bash PI_* env vars, and extension ctx.model / ctx.getContextUsage().",
      properties: {
        provider: {
          type: "string",
          default: "configured",
          description: "Provider ID exposed to tools via ctx.model.provider / PI_PROVIDER.",
        },
        modelId: {
          type: "string",
          default: "configured-default",
          description: "Model ID exposed to tools via ctx.model.id / PI_MODEL.",
        },
        modelName: {
          type: "string",
          default: "Configured Model",
          description: "Human-readable model name exposed via ctx.model.name.",
        },
        contextWindow: {
          type: "integer",
          minimum: 1,
          default: 200000,
          description: "Context window size in tokens exposed via ctx.model.contextWindow & ctx.getContextUsage().",
        },
        maxTokens: {
          type: "integer",
          minimum: 1,
          default: 16384,
          description: "Max output tokens exposed via ctx.model.maxTokens.",
        },
        thinkingLevel: {
          type: "string",
          enum: THINKING_LEVEL_VALUES,
          default: "medium",
          description: "Thinking level exposed via ctx.thinkingLevel & PI_REASONING_LEVEL.",
        },
        supportsImages: {
          type: "boolean",
          default: true,
          description: "Whether the downstream model accepts image inputs.",
        },
        simulatedUsedTokens: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Simulated used tokens reported by ctx.getContextUsage().",
        },
        imageResize: {
          type: "object",
          additionalProperties: false,
          description: "Image resize profile used when resizing oversized images.",
          properties: {
            autoResize: {
              type: "boolean",
              default: true,
              description: "Whether read tool and tool results automatically resize oversized images.",
            },
            maxWidth: {
              type: "integer",
              minimum: 1,
              default: 2000,
              description: "Maximum image width in pixels.",
            },
            maxHeight: {
              type: "integer",
              minimum: 1,
              default: 2000,
              description: "Maximum image height in pixels.",
            },
            maxBytes: {
              type: "integer",
              minimum: 1,
              default: Math.floor(4.5 * 1024 * 1024),
              description: "Maximum base64 payload size in bytes (default: 4.5 MiB).",
            },
            jpegQuality: {
              type: "integer",
              minimum: 1,
              maximum: 100,
              default: 80,
              description: "JPEG compression quality (1-100).",
            },
          },
        },
      },
    },
    bash: {
      type: "object",
      additionalProperties: false,
      description: "Shell tool settings for bash/powershell.",
      properties: {
        shellPath: {
          type: "string",
          description: "Explicit shell executable path (e.g. /bin/bash). Omit to use Pi's default shell detection.",
        },
        commandPrefix: {
          type: "string",
          description: "Optional command prefix prepended to every bash tool invocation.",
        },
        exposeSessionEnvironment: {
          type: "boolean",
          default: true,
          description: "Expose PI_* session/model environment variables inside bash/powershell.",
        },
      },
    },
    outputLimits: {
      type: "object",
      additionalProperties: false,
      description:
        "Output truncation thresholds. Pi's built-in tools internally cap at 2000 lines / 50KB; smaller values add an extra MCP-level truncation pass.",
      properties: {
        maxLines: {
          type: "integer",
          minimum: 1,
          default: DEFAULT_MAX_LINES,
          description: "Maximum text lines returned to the MCP client.",
        },
        maxBytes: {
          type: "integer",
          minimum: 1,
          default: DEFAULT_MAX_BYTES,
          description: "Maximum text bytes returned to the MCP client.",
        },
      },
    },
    plugins: {
      type: "object",
      additionalProperties: false,
      description: "Community plugin runtime options.",
      properties: {
        allowToolCallHooks: {
          type: "boolean",
          default: true,
          description: "Run community extensions' tool_call / tool_result hooks around tool execution.",
        },
        allowToolOverrides: {
          type: "boolean",
          default: true,
          description: "Allow community extensions to override built-in tools by registering the same name.",
        },
        includeInactiveExtensionTools: {
          type: "boolean",
          default: true,
          description: "Expose extension tools registered with defaultActive: false (excluding hidden tools).",
        },
        additionalExtensionPaths: {
          type: "array",
          items: { type: "string" },
          default: [],
          description: "Optional extra local extension paths loaded in addition to pluginsDir.",
        },
      },
    },
    http: {
      type: "object",
      additionalProperties: false,
      description: "Streamable HTTP transport settings (used when running with --http).",
      properties: {
        host: {
          type: "string",
          default: "127.0.0.1",
          description: "Hostname to bind when running with --http. Overridden by --host.",
        },
        port: {
          type: "integer",
          minimum: 1,
          maximum: 65535,
          default: 3000,
          description: "Port to listen on when running with --http. Overridden by --port.",
        },
        path: {
          type: "string",
          default: "/mcp",
          description: "Streamable HTTP endpoint path. Overridden by --path.",
        },
        stateless: {
          type: "boolean",
          default: false,
          description: "Handle each POST request statelessly without mcp-session-id tracking. Overridden by --stateless.",
        },
        allowedHosts: {
          type: "array",
          items: { type: "string" },
          description: "Optional allowed Host headers for DNS rebinding protection when binding non-localhost interfaces.",
        },
      },
    },
  },
} as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[] = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const temp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = temp;
    }
  }
  return dp[n];
}

function findClosestKey(key: string, allowed: ReadonlySet<string>): string | undefined {
  const lower = key.toLowerCase();
  let bestKey: string | undefined;
  let bestDistance = Infinity;
  for (const candidate of allowed) {
    const dist = levenshteinDistance(lower, candidate.toLowerCase());
    if (dist < bestDistance) {
      bestDistance = dist;
      bestKey = candidate;
    }
  }
  if (!bestKey) return undefined;
  const maxAllowed = Math.max(2, Math.floor(bestKey.length / 3));
  return bestDistance <= maxAllowed ? bestKey : undefined;
}

function checkUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix: string,
  errors: string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      const fullKey = prefix ? `${prefix}.${key}` : key;
      const suggestion = findClosestKey(key, allowed);
      const hint = suggestion ? ` (did you mean "${prefix ? `${prefix}.${suggestion}` : suggestion}"?)` : "";
      errors.push(`Unknown config key: ${fullKey}${hint}`);
    }
  }
}

function checkString(
  obj: Record<string, unknown>,
  key: string,
  prefix: string,
  errors: string[],
  allowEmpty = false,
): void {
  if (!(key in obj)) return;
  const val = obj[key];
  const full = prefix ? `${prefix}.${key}` : key;
  if (typeof val !== "string") {
    errors.push(`Invalid type for ${full}: expected string, got ${typeof val}`);
  } else if (!allowEmpty && val.trim().length === 0) {
    errors.push(`Invalid value for ${full}: must be a non-empty string`);
  }
}

function checkBoolean(obj: Record<string, unknown>, key: string, prefix: string, errors: string[]): void {
  if (!(key in obj)) return;
  const val = obj[key];
  const full = prefix ? `${prefix}.${key}` : key;
  if (typeof val !== "boolean") {
    errors.push(`Invalid type for ${full}: expected boolean, got ${typeof val}`);
  }
}

function checkIntegerRange(
  obj: Record<string, unknown>,
  key: string,
  prefix: string,
  min: number,
  max: number | undefined,
  errors: string[],
): void {
  if (!(key in obj)) return;
  const val = obj[key];
  const full = prefix ? `${prefix}.${key}` : key;
  if (typeof val !== "number" || !Number.isInteger(val)) {
    errors.push(`Invalid type for ${full}: expected integer, got ${typeof val === "number" ? val : typeof val}`);
    return;
  }
  if (val < min) {
    errors.push(`Invalid value for ${full}: must be >= ${min}, got ${val}`);
  } else if (max !== undefined && val > max) {
    errors.push(`Invalid value for ${full}: must be <= ${max}, got ${val}`);
  }
}

function checkStringArray(obj: Record<string, unknown>, key: string, prefix: string, errors: string[]): void {
  if (!(key in obj)) return;
  const val = obj[key];
  const full = prefix ? `${prefix}.${key}` : key;
  if (!Array.isArray(val)) {
    errors.push(`Invalid type for ${full}: expected array of strings`);
    return;
  }
  for (let i = 0; i < val.length; i++) {
    if (typeof val[i] !== "string" || val[i].trim().length === 0) {
      errors.push(`Invalid item at ${full}[${i}]: expected non-empty string`);
    }
  }
}

export function validateConfigObject(parsed: unknown): ConfigValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!isPlainObject(parsed)) {
    return { valid: false, errors: ["Config root must be a JSON object"], warnings };
  }

  checkUnknownKeys(
    parsed,
    new Set(["$schema", "cwd", "pluginsDir", "modelContext", "bash", "outputLimits", "plugins", "http"]),
    "",
    errors,
  );
  checkString(parsed, "$schema", "", errors);
  checkString(parsed, "cwd", "", errors);
  checkString(parsed, "pluginsDir", "", errors);

  if ("modelContext" in parsed) {
    if (!isPlainObject(parsed.modelContext)) {
      errors.push("Invalid type for modelContext: expected object");
    } else {
      const mc = parsed.modelContext;
      checkUnknownKeys(
        mc,
        new Set([
          "provider",
          "modelId",
          "modelName",
          "contextWindow",
          "maxTokens",
          "thinkingLevel",
          "supportsImages",
          "simulatedUsedTokens",
          "imageResize",
        ]),
        "modelContext",
        errors,
      );
      checkString(mc, "provider", "modelContext", errors);
      checkString(mc, "modelId", "modelContext", errors);
      checkString(mc, "modelName", "modelContext", errors);
      checkIntegerRange(mc, "contextWindow", "modelContext", 1, undefined, errors);
      checkIntegerRange(mc, "maxTokens", "modelContext", 1, undefined, errors);
      checkBoolean(mc, "supportsImages", "modelContext", errors);
      checkIntegerRange(mc, "simulatedUsedTokens", "modelContext", 0, undefined, errors);
      if ("thinkingLevel" in mc) {
        if (typeof mc.thinkingLevel !== "string" || !VALID_THINKING_LEVELS.has(mc.thinkingLevel as ThinkingLevel)) {
          errors.push(
            `Invalid value for modelContext.thinkingLevel: expected one of ${THINKING_LEVEL_VALUES.join(", ")}`,
          );
        }
      }
      if ("imageResize" in mc) {
        if (!isPlainObject(mc.imageResize)) {
          errors.push("Invalid type for modelContext.imageResize: expected object");
        } else {
          const ir = mc.imageResize;
          checkUnknownKeys(
            ir,
            new Set(["autoResize", "maxWidth", "maxHeight", "maxBytes", "jpegQuality"]),
            "modelContext.imageResize",
            errors,
          );
          checkBoolean(ir, "autoResize", "modelContext.imageResize", errors);
          checkIntegerRange(ir, "maxWidth", "modelContext.imageResize", 1, undefined, errors);
          checkIntegerRange(ir, "maxHeight", "modelContext.imageResize", 1, undefined, errors);
          checkIntegerRange(ir, "maxBytes", "modelContext.imageResize", 1, undefined, errors);
          checkIntegerRange(ir, "jpegQuality", "modelContext.imageResize", 1, 100, errors);
        }
      }
    }
  }

  if ("bash" in parsed) {
    if (!isPlainObject(parsed.bash)) {
      errors.push("Invalid type for bash: expected object");
    } else {
      const bash = parsed.bash;
      checkUnknownKeys(bash, new Set(["shellPath", "commandPrefix", "exposeSessionEnvironment"]), "bash", errors);
      checkString(bash, "shellPath", "bash", errors);
      checkString(bash, "commandPrefix", "bash", errors, true);
      checkBoolean(bash, "exposeSessionEnvironment", "bash", errors);
    }
  }

  if ("outputLimits" in parsed) {
    if (!isPlainObject(parsed.outputLimits)) {
      errors.push("Invalid type for outputLimits: expected object");
    } else {
      const limits = parsed.outputLimits;
      checkUnknownKeys(limits, new Set(["maxLines", "maxBytes"]), "outputLimits", errors);
      checkIntegerRange(limits, "maxLines", "outputLimits", 1, undefined, errors);
      checkIntegerRange(limits, "maxBytes", "outputLimits", 1, undefined, errors);
    }
  }

  if ("plugins" in parsed) {
    if (!isPlainObject(parsed.plugins)) {
      errors.push("Invalid type for plugins: expected object");
    } else {
      const plugins = parsed.plugins;
      checkUnknownKeys(
        plugins,
        new Set([
          "allowToolCallHooks",
          "allowToolOverrides",
          "includeInactiveExtensionTools",
          "additionalExtensionPaths",
        ]),
        "plugins",
        errors,
      );
      checkBoolean(plugins, "allowToolCallHooks", "plugins", errors);
      checkBoolean(plugins, "allowToolOverrides", "plugins", errors);
      checkBoolean(plugins, "includeInactiveExtensionTools", "plugins", errors);
      checkStringArray(plugins, "additionalExtensionPaths", "plugins", errors);
    }
  }

  if ("http" in parsed) {
    if (!isPlainObject(parsed.http)) {
      errors.push("Invalid type for http: expected object");
    } else {
      const http = parsed.http;
      checkUnknownKeys(http, new Set(["host", "port", "path", "stateless", "allowedHosts"]), "http", errors);
      checkString(http, "host", "http", errors);
      checkIntegerRange(http, "port", "http", 1, 65535, errors);
      checkString(http, "path", "http", errors);
      checkBoolean(http, "stateless", "http", errors);
      checkStringArray(http, "allowedHosts", "http", errors);
      if (
        typeof http.host === "string" &&
        http.host !== "127.0.0.1" &&
        http.host !== "localhost" &&
        http.host !== "::1" &&
        (!Array.isArray(http.allowedHosts) || http.allowedHosts.length === 0)
      ) {
        warnings.push(
          `http.host is "${http.host}" without http.allowedHosts; consider setting allowedHosts for non-localhost deployments.`,
        );
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

export function validateConfigFile(targetPath: string): ConfigValidationResult {
  const resolved = resolveMaybeRelative(targetPath, process.cwd());
  if (!existsSync(resolved)) {
    return { valid: false, configPath: resolved, errors: [`Config file not found: ${resolved}`], warnings: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(resolved, "utf-8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { valid: false, configPath: resolved, errors: [`Invalid JSON in ${resolved}: ${message}`], warnings: [] };
  }
  return { ...validateConfigObject(parsed), configPath: resolved };
}

export function writeDefaultConfigFile(targetPath: string, options: WriteDefaultConfigOptions = {}): void {
  if (existsSync(targetPath) && !options.force) {
    throw new Error(`Config file already exists: ${targetPath} (pass --force to overwrite)`);
  }
  const defaults = createDefaultConfig();
  const serializable: PartialPiMcpConfig = {
    $schema: CONFIG_SCHEMA_URL,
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
