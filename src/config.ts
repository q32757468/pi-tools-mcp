import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ThinkingLevel } from "./types.js";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "./utils/truncate.js";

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

/** Default MCP server name advertised to clients when not configured. */
export const DEFAULT_SERVER_NAME = "pi-tools-mcp";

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

export interface SkillsConfig {
  /** Enable the built-in `skill` tool. Default: true */
  enabled: boolean;
  /** Scan Pi's default project and user skill directories. Default: true */
  includeDefaultPaths: boolean;
  /** Scan project-local skill directories (.pi/skills and ancestor .agents/skills). Default: true */
  includeProjectSkills: boolean;
  /** Optional extra skill directories or markdown files loaded in addition to default paths. */
  paths: string[];
  /** Maximum character budget for embedding <available_skills> inside the `skill` tool description. Default: 8000 */
  maxDescriptionChars: number;
  /** Maximum supporting file paths listed in <skill_files> for directory-based skills (0 disables). Default: 50 */
  maxSupportFiles: number;
}

export interface OAuthClientConfig {
  /** OAuth 2.0 confidential client ID. */
  clientId: string;
  /** OAuth 2.0 client secret (supports ${ENV_VAR} placeholder). */
  clientSecret: string;
  /** Optional allowed scopes for this client. */
  scopes?: string[];
}

export interface HttpOAuthConfig {
  /** Enable built-in OAuth 2.0 client_credentials token issuance and bearer verification. */
  enabled: boolean;
  /** OAuth token endpoint path. Default: /oauth/token */
  tokenEndpointPath: string;
  /** Issued access token lifetime in seconds. Default: 3600 */
  tokenTtlSeconds: number;
  /** HMAC-SHA256 signing secret for issued JWT access tokens (random per-process secret if omitted). */
  signingSecret?: string;
  /** Configured OAuth 2.0 clients allowed to exchange client_id + client_secret for tokens. */
  clients: OAuthClientConfig[];
}

export interface HttpApiKeyConfig {
  /** Request header name containing the API key (case-insensitive). Default: x-api-key */
  header: string;
  /** Accepted static API keys (supports ${ENV_VAR} placeholders). */
  keys: string[];
}

export interface HttpBasicAuthUser {
  /** HTTP Basic authentication username (must not contain ':'). */
  username: string;
  /** HTTP Basic authentication password (supports ${ENV_VAR} placeholder). */
  password: string;
}

export interface HttpAuthConfig {
  /** Optional canonical public base URL (e.g. https://mcp.example.com) used in OAuth metadata & WWW-Authenticate. */
  publicUrl?: string;
  /** Require authentication on GET /health as well. Default: false (unauthenticated /health omits tool names). */
  protectHealth: boolean;
  /** Built-in OAuth 2.0 client_credentials configuration. */
  oauth: HttpOAuthConfig;
  /** Static Bearer tokens accepted in Authorization: Bearer <token>. */
  bearerTokens: string[];
  /** Static API key header authentication configuration. */
  apiKeys?: HttpApiKeyConfig;
  /** HTTP Basic authentication users. */
  basic: HttpBasicAuthUser[];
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
  /** Optional HTTP authentication settings supporting OAuth client_credentials, Bearer, API Key, and Basic auth. */
  auth?: HttpAuthConfig;
}

export type PartialHttpAuthConfig = {
  publicUrl?: string;
  protectHealth?: boolean;
  oauth?: Partial<Omit<HttpOAuthConfig, "clients">> & {
    clients?: Array<Partial<OAuthClientConfig>>;
  };
  bearerTokens?: string[];
  apiKeys?: Partial<HttpApiKeyConfig>;
  basic?: Array<Partial<HttpBasicAuthUser>>;
};

export interface PiMcpConfig {
  /** MCP server name exposed to clients in serverInfo, /health, and HTTP auth metadata. */
  serverName: string;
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
  /** Pi Agent Skills discovery and `skill` tool options. */
  skills: SkillsConfig;
  /** HTTP transport settings. */
  http: HttpServerConfig;
}

export type PartialPiMcpConfig = {
  $schema?: string;
  serverName?: string;
  cwd?: string;
  pluginsDir?: string;
  modelContext?: Partial<Omit<ModelContextConfig, "imageResize">> & {
    imageResize?: Partial<ImageResizeConfig>;
  };
  bash?: Partial<BashToolConfig>;
  outputLimits?: Partial<OutputLimitsConfig>;
  plugins?: Partial<PluginsConfig>;
  skills?: Partial<SkillsConfig>;
  http?: Partial<Omit<HttpServerConfig, "auth">> & {
    auth?: PartialHttpAuthConfig;
  };
};

export interface LoadConfigOptions {
  configPath?: string;
  serverName?: string;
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
    serverName: DEFAULT_SERVER_NAME,
    cwd: process.cwd(),
    pluginsDir: baseDir ? path.resolve(baseDir, "plugins") : getDefaultPluginsDir(),
    modelContext: {
      provider: "configured",
      modelId: "configured-default",
      modelName: "Configured Model",
      contextWindow: 1_000_000,
      maxTokens: 65_536,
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
    skills: {
      enabled: true,
      includeDefaultPaths: true,
      includeProjectSkills: true,
      paths: [],
      maxDescriptionChars: 8000,
      maxSupportFiles: 50,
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

/** RFC 9110 HTTP header field-name token syntax. */
export const HTTP_HEADER_NAME_REGEX = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Safe literal URL path characters (rejects Express route syntax like :param, *, ?, {}, (), +). */
export const SAFE_LITERAL_URL_PATH_REGEX = /^\/[A-Za-z0-9._~/-]*$/;

/** ASCII control characters disallowed in serverName (prevents HTTP header injection in realm). */
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;

export function normalizeServerName(raw: unknown, fieldPath = "serverName"): string {
  if (typeof raw !== "string") {
    throw new Error(`Invalid type for ${fieldPath}: expected string, got ${typeof raw}`);
  }
  if (CONTROL_CHAR_REGEX.test(raw)) {
    throw new Error(`Invalid value for ${fieldPath}: must not contain control characters`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`Invalid value for ${fieldPath}: must be a non-empty string`);
  }
  return trimmed;
}

/** Minimum HS256 JWT signing key length in bytes (RFC 7518 Section 3.2). */
export const MIN_HMAC_SIGNING_SECRET_BYTES = 32;

export function isSafeLiteralUrlPath(routePath: string): boolean {
  if (!SAFE_LITERAL_URL_PATH_REGEX.test(routePath)) {
    return false;
  }
  if (routePath.includes("//")) {
    return false;
  }
  const segments = routePath.split("/");
  return !segments.includes("..") && !segments.includes(".");
}

function extractPlaceholderName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value.trim());
  return match?.[1];
}

function isEnvPlaceholder(value: string): boolean {
  return extractPlaceholderName(value) !== undefined;
}

function resolveSecretString(rawValue: string, fieldPath: string, consumedPlaceholders?: Set<string>): string {
  const match = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(rawValue.trim());
  if (!match) {
    return rawValue;
  }
  const envName = match[1];
  consumedPlaceholders?.add(envName);
  const resolved = process.env[envName];
  if (typeof resolved !== "string" || resolved.length === 0) {
    throw new Error(`Environment variable ${envName} referenced by ${fieldPath} is not set`);
  }
  return resolved;
}

function normalizeEndpointPath(raw: unknown, fallback: string): string {
  const candidate = typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : fallback;
  return candidate.startsWith("/") ? candidate : `/${candidate}`;
}

function normalizeExpressRouteForCompare(routePath: string): string {
  const withSlash = routePath.startsWith("/") ? routePath : `/${routePath}`;
  const stripped = withSlash.replace(/\/+$/, "");
  return (stripped || "/").toLowerCase();
}

export function isConflictingOAuthTokenRoute(tokenEndpointPath: string, mcpPath: string, publicUrl?: string): boolean {
  const normalizedMcp = normalizeExpressRouteForCompare(mcpPath);
  const candidates = [tokenEndpointPath];
  if (publicUrl) {
    try {
      const prefix = new URL(publicUrl).pathname.replace(/\/+$/, "");
      if (prefix) {
        candidates.push(`${prefix}${tokenEndpointPath}`);
      }
    } catch {
      // Invalid publicUrl is reported separately.
    }
  }

  for (const candidate of candidates) {
    const normalized = normalizeExpressRouteForCompare(candidate);
    if (
      normalized === normalizedMcp ||
      normalized === "/health" ||
      normalized === "/oauth/authorize" ||
      normalized === "/.well-known" ||
      normalized.startsWith("/.well-known/")
    ) {
      return true;
    }
  }
  return false;
}

export function normalizeHttpPublicUrl(raw: string, fieldPath: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid URL for ${fieldPath}: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Invalid URL protocol for ${fieldPath}: expected http: or https:, got ${parsed.protocol}`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`Invalid URL for ${fieldPath}: query strings and fragments are not allowed`);
  }
  const cleanPath = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "");
  if (cleanPath && !isSafeLiteralUrlPath(cleanPath)) {
    throw new Error(`Invalid URL path for ${fieldPath}: "${cleanPath}" must be a literal URL path`);
  }
  return `${parsed.origin}${cleanPath}`;
}

function parseScopes(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    const cleaned = raw
      .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      .map((item) => item.trim());
    return cleaned.length > 0 ? Array.from(new Set(cleaned)) : undefined;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const cleaned = raw
      .split(/[\s,]+/)
      .map((part) => part.trim())
      .filter(Boolean);
    return cleaned.length > 0 ? Array.from(new Set(cleaned)) : undefined;
  }
  return undefined;
}

function resolveHttpAuthConfig(
  rawAuthInput: unknown,
  rawHttp: Record<string, unknown>,
  mcpPath: string,
): HttpAuthConfig | undefined {
  const envPublicUrl = [process.env.PI_MCP_HTTP_PUBLIC_URL, process.env.PI_MCP_OAUTH_PUBLIC_URL].find(
    (value) => typeof value === "string" && value.trim().length > 0,
  );
  const rawEnvOAuthClientId = process.env.PI_MCP_OAUTH_CLIENT_ID;
  const rawEnvOAuthClientSecret = process.env.PI_MCP_OAUTH_CLIENT_SECRET;
  const hasRawEnvClientId = rawEnvOAuthClientId !== undefined && rawEnvOAuthClientId.length > 0;
  const hasRawEnvClientSecret = rawEnvOAuthClientSecret !== undefined && rawEnvOAuthClientSecret.length > 0;
  const envOAuthClientId = rawEnvOAuthClientId?.trim();
  if (hasRawEnvClientId && (!envOAuthClientId || envOAuthClientId.length === 0)) {
    throw new Error("Invalid PI_MCP_OAUTH_CLIENT_ID: must be a non-empty string");
  }
  const envOAuthClientSecret = rawEnvOAuthClientSecret;
  const envOAuthScopes = process.env.PI_MCP_OAUTH_SCOPES;
  const envOAuthSigningSecret = process.env.PI_MCP_OAUTH_SIGNING_SECRET;
  const envBearerToken = process.env.PI_MCP_BEARER_TOKEN;
  const envApiKey = process.env.PI_MCP_API_KEY;
  const envApiKeyHeader = process.env.PI_MCP_API_KEY_HEADER;
  const rawEnvBasicUser = process.env.PI_MCP_BASIC_USERNAME;
  const rawEnvBasicPass = process.env.PI_MCP_BASIC_PASSWORD;
  const hasRawEnvBasicUser = rawEnvBasicUser !== undefined && rawEnvBasicUser.length > 0;
  const hasRawEnvBasicPass = rawEnvBasicPass !== undefined && rawEnvBasicPass.length > 0;
  const envBasicUser = rawEnvBasicUser?.trim();
  if (hasRawEnvBasicUser && (!envBasicUser || envBasicUser.length === 0)) {
    throw new Error('Invalid PI_MCP_BASIC_USERNAME: must be non-empty and must not contain ":"');
  }
  const envBasicPass = rawEnvBasicPass;

  const hasEnvAuth = Boolean(
    envPublicUrl ||
      hasRawEnvClientId ||
      hasRawEnvClientSecret ||
      envOAuthSigningSecret ||
      envBearerToken ||
      envApiKey ||
      envApiKeyHeader ||
      hasRawEnvBasicUser ||
      hasRawEnvBasicPass,
  );

  if (rawAuthInput === undefined && !hasEnvAuth) {
    return undefined;
  }

  if (rawAuthInput !== undefined) {
    const authErrors: string[] = [];
    validateHttpAuthObject(rawAuthInput, { ...rawHttp, path: mcpPath }, authErrors, []);
    if (authErrors.length > 0) {
      throw new Error(`Invalid http.auth configuration:\n- ${authErrors.join("\n- ")}`);
    }
  }

  const rawAuth = isPlainObject(rawAuthInput) ? (rawAuthInput as PartialHttpAuthConfig) : undefined;
  const consumedPlaceholders = new Set<string>();

  const rawOauth = rawAuth?.oauth ?? {};
  const hasRawClients =
    Array.isArray(rawOauth.clients) &&
    rawOauth.clients.some(
      (entry) =>
        Boolean(entry) &&
        typeof entry.clientId === "string" &&
        entry.clientId.trim().length > 0 &&
        typeof entry.clientSecret === "string" &&
        entry.clientSecret.length > 0,
    );
  const hasEnvOAuthClient = Boolean(envOAuthClientId && hasRawEnvClientSecret);
  const oauthEnabled =
    typeof rawOauth.enabled === "boolean" ? rawOauth.enabled : hasRawClients || hasEnvOAuthClient;

  const clients: OAuthClientConfig[] = [];
  const seenClientIds = new Set<string>();

  if (oauthEnabled) {
    if (Array.isArray(rawOauth.clients)) {
      for (let i = 0; i < rawOauth.clients.length; i++) {
        const entry = rawOauth.clients[i];
        if (!entry || typeof entry.clientId !== "string" || typeof entry.clientSecret !== "string") {
          continue;
        }
        const clientId = entry.clientId.trim();
        const clientSecret = resolveSecretString(
          entry.clientSecret,
          `http.auth.oauth.clients[${i}].clientSecret`,
          consumedPlaceholders,
        );
        if (!clientId || !clientSecret) continue;
        if (seenClientIds.has(clientId)) {
          throw new Error(`Duplicate OAuth clientId in http.auth.oauth.clients: ${clientId}`);
        }
        seenClientIds.add(clientId);
        clients.push({
          clientId,
          clientSecret,
          scopes: parseScopes(entry.scopes),
        });
      }
    }

    if (
      (hasRawEnvClientId && !hasRawEnvClientSecret) ||
      (!hasRawEnvClientId && hasRawEnvClientSecret && !consumedPlaceholders.has("PI_MCP_OAUTH_CLIENT_SECRET"))
    ) {
      throw new Error("Both PI_MCP_OAUTH_CLIENT_ID and PI_MCP_OAUTH_CLIENT_SECRET must be set together");
    }

    if (envOAuthClientId && envOAuthClientSecret) {
      const existingIdx = clients.findIndex((c) => c.clientId === envOAuthClientId);
      const existingScopes = existingIdx >= 0 ? clients[existingIdx].scopes : undefined;
      const envClient: OAuthClientConfig = {
        clientId: envOAuthClientId,
        clientSecret: envOAuthClientSecret,
        scopes: parseScopes(envOAuthScopes) ?? existingScopes,
      };
      if (existingIdx >= 0) {
        clients[existingIdx] = envClient;
      } else {
        clients.push(envClient);
      }
    }
  } else if (
    (hasRawEnvClientId && !hasRawEnvClientSecret) ||
    (!hasRawEnvClientId && hasRawEnvClientSecret)
  ) {
    throw new Error("Both PI_MCP_OAUTH_CLIENT_ID and PI_MCP_OAUTH_CLIENT_SECRET must be set together");
  }

  const rawPublicUrl =
    envPublicUrl && envPublicUrl.trim().length > 0
      ? envPublicUrl
      : typeof rawAuth?.publicUrl === "string" && rawAuth.publicUrl.trim().length > 0
        ? rawAuth.publicUrl
        : undefined;
  const resolvedPublicUrl = rawPublicUrl ? normalizeHttpPublicUrl(rawPublicUrl, "http.auth.publicUrl") : undefined;

  const tokenEndpointPath = normalizeEndpointPath(rawOauth.tokenEndpointPath, "/oauth/token");
  if (oauthEnabled) {
    if (!isSafeLiteralUrlPath(tokenEndpointPath)) {
      throw new Error(
        `Invalid http.auth.oauth.tokenEndpointPath: "${tokenEndpointPath}" must be a literal URL path`,
      );
    }
    if (isConflictingOAuthTokenRoute(tokenEndpointPath, mcpPath, resolvedPublicUrl)) {
      throw new Error(
        `Invalid http.auth.oauth.tokenEndpointPath: "${tokenEndpointPath}" conflicts with reserved server routes`,
      );
    }
  }

  const signingSecretSource = !oauthEnabled
    ? undefined
    : envOAuthSigningSecret && envOAuthSigningSecret.length > 0
      ? envOAuthSigningSecret
      : typeof rawOauth.signingSecret === "string" && rawOauth.signingSecret.trim().length > 0
        ? resolveSecretString(rawOauth.signingSecret, "http.auth.oauth.signingSecret", consumedPlaceholders)
        : undefined;
  if (
    oauthEnabled &&
    signingSecretSource !== undefined &&
    Buffer.byteLength(signingSecretSource, "utf8") < MIN_HMAC_SIGNING_SECRET_BYTES
  ) {
    throw new Error(
      `Invalid OAuth signingSecret: must be at least ${MIN_HMAC_SIGNING_SECRET_BYTES} bytes (256 bits) for HS256`,
    );
  }

  const bearerSet = new Set<string>();
  if (Array.isArray(rawAuth?.bearerTokens)) {
    for (let i = 0; i < rawAuth.bearerTokens.length; i++) {
      const rawToken = rawAuth.bearerTokens[i];
      if (typeof rawToken === "string" && rawToken.trim().length > 0) {
        const resolved = resolveSecretString(rawToken, `http.auth.bearerTokens[${i}]`, consumedPlaceholders).trim();
        if (!resolved) {
          throw new Error(`Invalid http.auth.bearerTokens[${i}]: must not be empty`);
        }
        bearerSet.add(resolved);
      }
    }
  }
  if (envBearerToken !== undefined && envBearerToken.length > 0) {
    const trimmedBearer = envBearerToken.trim();
    if (!trimmedBearer) {
      throw new Error("Invalid PI_MCP_BEARER_TOKEN: must not be whitespace-only");
    }
    bearerSet.add(trimmedBearer);
  }

  const apiKeySet = new Set<string>();
  if (Array.isArray(rawAuth?.apiKeys?.keys)) {
    for (let i = 0; i < rawAuth.apiKeys.keys.length; i++) {
      const rawKey = rawAuth.apiKeys.keys[i];
      if (typeof rawKey === "string" && rawKey.trim().length > 0) {
        const resolved = resolveSecretString(rawKey, `http.auth.apiKeys.keys[${i}]`, consumedPlaceholders).trim();
        if (!resolved) {
          throw new Error(`Invalid http.auth.apiKeys.keys[${i}]: must not be empty`);
        }
        apiKeySet.add(resolved);
      }
    }
  }
  if (envApiKey !== undefined && envApiKey.length > 0) {
    const trimmedKey = envApiKey.trim();
    if (!trimmedKey) {
      throw new Error("Invalid PI_MCP_API_KEY: must not be whitespace-only");
    }
    apiKeySet.add(trimmedKey);
  }

  const apiKeyHeader = (
    envApiKeyHeader?.trim() ||
    (typeof rawAuth?.apiKeys?.header === "string" && rawAuth.apiKeys.header.trim()) ||
    "x-api-key"
  ).toLowerCase();
  if (!HTTP_HEADER_NAME_REGEX.test(apiKeyHeader)) {
    throw new Error(
      `Invalid API key header name "${apiKeyHeader}": must be a valid HTTP header token (RFC 9110)`,
    );
  }

  const basicUsers: HttpBasicAuthUser[] = [];
  const seenUsers = new Set<string>();
  if (Array.isArray(rawAuth?.basic)) {
    for (let i = 0; i < rawAuth.basic.length; i++) {
      const entry = rawAuth.basic[i];
      if (!entry || typeof entry.username !== "string" || typeof entry.password !== "string") {
        continue;
      }
      const username = entry.username.trim();
      if (!username || username.includes(":")) {
        throw new Error(`Invalid http.auth.basic[${i}].username: must be non-empty and must not contain ":"`);
      }
      if (seenUsers.has(username)) {
        throw new Error(`Duplicate username in http.auth.basic: ${username}`);
      }
      seenUsers.add(username);
      basicUsers.push({
        username,
        password: resolveSecretString(entry.password, `http.auth.basic[${i}].password`, consumedPlaceholders),
      });
    }
  }
  if (
    (hasRawEnvBasicUser && !hasRawEnvBasicPass) ||
    (!hasRawEnvBasicUser && hasRawEnvBasicPass && !consumedPlaceholders.has("PI_MCP_BASIC_PASSWORD"))
  ) {
    throw new Error("Both PI_MCP_BASIC_USERNAME and PI_MCP_BASIC_PASSWORD must be set together");
  }
  if (envBasicUser && envBasicPass) {
    if (envBasicUser.includes(":")) {
      throw new Error('Invalid PI_MCP_BASIC_USERNAME: must be non-empty and must not contain ":"');
    }
    const existingIdx = basicUsers.findIndex((u) => u.username === envBasicUser);
    if (existingIdx >= 0) {
      basicUsers[existingIdx] = { username: envBasicUser, password: envBasicPass };
    } else {
      basicUsers.push({ username: envBasicUser, password: envBasicPass });
    }
  }

  const resolvedAuth: HttpAuthConfig = {
    publicUrl: resolvedPublicUrl,
    protectHealth: typeof rawAuth?.protectHealth === "boolean" ? rawAuth.protectHealth : false,
    oauth: {
      enabled: oauthEnabled,
      tokenEndpointPath,
      tokenTtlSeconds: asPositiveInt(rawOauth.tokenTtlSeconds, 3600),
      signingSecret: signingSecretSource,
      clients,
    },
    bearerTokens: Array.from(bearerSet),
    apiKeys:
      apiKeySet.size > 0 || rawAuth?.apiKeys !== undefined
        ? {
            header: apiKeyHeader,
            keys: Array.from(apiKeySet),
          }
        : undefined,
    basic: basicUsers,
  };

  if (resolvedAuth.oauth.enabled && resolvedAuth.oauth.clients.length === 0) {
    throw new Error(
      "http.auth.oauth is enabled but no OAuth clients are configured (set http.auth.oauth.clients or PI_MCP_OAUTH_CLIENT_ID / PI_MCP_OAUTH_CLIENT_SECRET)",
    );
  }
  if (resolvedAuth.apiKeys && resolvedAuth.apiKeys.keys.length === 0) {
    throw new Error("http.auth.apiKeys is configured but no API keys are set (set http.auth.apiKeys.keys or PI_MCP_API_KEY)");
  }
  if (resolvedAuth.protectHealth && summarizeHttpAuthMethods(resolvedAuth).length === 0) {
    throw new Error("http.auth.protectHealth is true, but no authentication methods are configured");
  }
  if (rawOauth.enabled !== false && summarizeHttpAuthMethods(resolvedAuth).length === 0) {
    throw new Error(
      "http.auth is configured but no authentication methods are active; configure oauth clients, bearerTokens, apiKeys, or basic auth (or remove http.auth)",
    );
  }

  return resolvedAuth;
}

/** Returns enabled HTTP auth strategy labels (e.g. ["oauth", "bearer", "api-key", "basic"]). */
export function summarizeHttpAuthMethods(auth?: HttpAuthConfig): string[] {
  if (!auth) return [];
  const methods: string[] = [];
  if (auth.oauth.enabled && auth.oauth.clients.length > 0) {
    methods.push("oauth");
  }
  if (auth.bearerTokens.length > 0) {
    methods.push("bearer");
  }
  if (auth.apiKeys && auth.apiKeys.keys.length > 0) {
    methods.push("api-key");
  }
  if (auth.basic.length > 0) {
    methods.push("basic");
  }
  return methods;
}

/** Returns a deep copy of PiMcpConfig with HTTP authentication secrets redacted for safe display. */
export function redactConfigForDisplay(config: PiMcpConfig): PiMcpConfig {
  const cloned = structuredClone(config);
  const auth = cloned.http.auth;
  if (!auth) {
    return cloned;
  }
  if (auth.oauth.signingSecret) {
    auth.oauth.signingSecret = "***REDACTED***";
  }
  auth.oauth.clients = auth.oauth.clients.map((client) => ({
    ...client,
    clientSecret: "***REDACTED***",
  }));
  auth.bearerTokens = auth.bearerTokens.map(() => "***REDACTED***");
  if (auth.apiKeys) {
    auth.apiKeys.keys = auth.apiKeys.keys.map(() => "***REDACTED***");
  }
  auth.basic = auth.basic.map((entry) => ({
    ...entry,
    password: "***REDACTED***",
  }));
  return cloned;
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
  const rawSkills = raw.skills ?? {};
  const rawHttp = raw.http ?? {};

  const serverName =
    options.serverName !== undefined
      ? normalizeServerName(options.serverName, "--server-name")
      : raw.serverName !== undefined
        ? normalizeServerName(raw.serverName, "serverName")
        : defaults.serverName;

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

  const skillPaths = Array.isArray(rawSkills.paths)
    ? rawSkills.paths
        .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
        .map((entry) => resolveMaybeRelative(entry.trim(), configBaseDir))
    : defaults.skills.paths;

  const httpPath = options.httpPath ?? (typeof rawHttp.path === "string" && rawHttp.path ? rawHttp.path : defaults.http.path);
  const normalizedHttpPath = httpPath.startsWith("/") ? httpPath : `/${httpPath}`;

  const config: PiMcpConfig = {
    serverName,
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
    skills: {
      enabled: typeof rawSkills.enabled === "boolean" ? rawSkills.enabled : defaults.skills.enabled,
      includeDefaultPaths:
        typeof rawSkills.includeDefaultPaths === "boolean"
          ? rawSkills.includeDefaultPaths
          : defaults.skills.includeDefaultPaths,
      includeProjectSkills:
        typeof rawSkills.includeProjectSkills === "boolean"
          ? rawSkills.includeProjectSkills
          : defaults.skills.includeProjectSkills,
      paths: skillPaths,
      maxDescriptionChars: asPositiveInt(rawSkills.maxDescriptionChars, defaults.skills.maxDescriptionChars),
      maxSupportFiles: asNonNegativeInt(rawSkills.maxSupportFiles, defaults.skills.maxSupportFiles),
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
      auth: resolveHttpAuthConfig(rawHttp.auth, rawHttp as Record<string, unknown>, normalizedHttpPath),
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
    serverName: {
      type: "string",
      minLength: 1,
      default: DEFAULT_SERVER_NAME,
      description:
        "MCP server name exposed in serverInfo, /health, and HTTP auth metadata. Overridden by --server-name.",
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
          default: 1000000,
          description: "Context window size in tokens exposed via ctx.model.contextWindow & ctx.getContextUsage().",
        },
        maxTokens: {
          type: "integer",
          minimum: 1,
          default: 65536,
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
    skills: {
      type: "object",
      additionalProperties: false,
      description: "Pi Agent Skills discovery and `skill` tool options.",
      properties: {
        enabled: {
          type: "boolean",
          default: true,
          description: "Enable the built-in `skill` tool.",
        },
        includeDefaultPaths: {
          type: "boolean",
          default: true,
          description:
            "Scan Pi's default skill locations (~/.pi/agent/skills, ~/.agents/skills, .pi/skills, and ancestor .agents/skills).",
        },
        includeProjectSkills: {
          type: "boolean",
          default: true,
          description: "Scan project-local skill directories (.pi/skills and ancestor .agents/skills).",
        },
        paths: {
          type: "array",
          items: { type: "string" },
          default: [],
          description: "Optional extra skill directories or markdown files loaded in addition to default paths.",
        },
        maxDescriptionChars: {
          type: "integer",
          minimum: 1,
          default: 8000,
          description: "Maximum character budget for embedding <available_skills> inside the `skill` tool description.",
        },
        maxSupportFiles: {
          type: "integer",
          minimum: 0,
          default: 50,
          description: "Maximum supporting file paths listed in <skill_files> for directory-based skills (0 disables).",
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
        auth: {
          type: "object",
          additionalProperties: false,
          description:
            "Optional HTTP authentication settings. Multiple strategies can be enabled simultaneously (OAuth client_credentials, static Bearer tokens, API keys, and Basic auth).",
          properties: {
            publicUrl: {
              type: "string",
              description:
                "Optional canonical public base URL (e.g. https://mcp.example.com) advertised in OAuth metadata and WWW-Authenticate headers.",
            },
            protectHealth: {
              type: "boolean",
              default: false,
              description:
                "Require authentication on GET /health. When false and auth is active, unauthenticated /health omits tool names.",
            },
            oauth: {
              type: "object",
              additionalProperties: false,
              description: "Built-in OAuth 2.0 client_credentials token issuance and Bearer verification.",
              properties: {
                enabled: {
                  type: "boolean",
                  description:
                    "Enable built-in OAuth 2.0 client_credentials server. Defaults to true when clients are configured.",
                },
                tokenEndpointPath: {
                  type: "string",
                  default: "/oauth/token",
                  description: "Path for the OAuth 2.0 token endpoint.",
                },
                tokenTtlSeconds: {
                  type: "integer",
                  minimum: 1,
                  default: 3600,
                  description: "Lifetime in seconds of issued JWT access tokens.",
                },
                signingSecret: {
                  type: "string",
                  description:
                    "HS256 secret used to sign/verify issued JWT access tokens (supports ${ENV_VAR}; random per-process secret generated if omitted).",
                },
                clients: {
                  type: "array",
                  default: [],
                  description: "Configured confidential OAuth clients allowed to request access tokens.",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    required: ["clientId", "clientSecret"],
                    properties: {
                      clientId: {
                        type: "string",
                        description: "OAuth 2.0 client_id.",
                      },
                      clientSecret: {
                        type: "string",
                        description: "OAuth 2.0 client_secret (supports ${ENV_VAR}).",
                      },
                      scopes: {
                        type: "array",
                        items: { type: "string" },
                        description: "Optional allowed scopes for this client.",
                      },
                    },
                  },
                },
              },
            },
            bearerTokens: {
              type: "array",
              items: { type: "string" },
              default: [],
              description: "Static Bearer tokens accepted via Authorization: Bearer <token> (supports ${ENV_VAR}).",
            },
            apiKeys: {
              type: "object",
              additionalProperties: false,
              description: "Static API key header authentication.",
              properties: {
                header: {
                  type: "string",
                  default: "x-api-key",
                  description: "HTTP header name carrying the API key (matched case-insensitively).",
                },
                keys: {
                  type: "array",
                  items: { type: "string" },
                  default: [],
                  description: "Accepted API key values (supports ${ENV_VAR}).",
                },
              },
            },
            basic: {
              type: "array",
              default: [],
              description: "HTTP Basic authentication credentials.",
              items: {
                type: "object",
                additionalProperties: false,
                required: ["username", "password"],
                properties: {
                  username: {
                    type: "string",
                    description: "Basic auth username (must not contain ':').",
                  },
                  password: {
                    type: "string",
                    description: "Basic auth password (supports ${ENV_VAR}).",
                  },
                },
              },
            },
          },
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

function validateHttpAuthObject(
  rawAuth: unknown,
  httpObj: Record<string, unknown>,
  errors: string[],
  warnings: string[],
): void {
  if (!isPlainObject(rawAuth)) {
    errors.push("Invalid type for http.auth: expected object");
    return;
  }

  checkUnknownKeys(
    rawAuth,
    new Set(["publicUrl", "protectHealth", "oauth", "bearerTokens", "apiKeys", "basic"]),
    "http.auth",
    errors,
  );
  checkString(rawAuth, "publicUrl", "http.auth", errors);
  if (typeof rawAuth.publicUrl === "string" && rawAuth.publicUrl.trim().length > 0) {
    try {
      normalizeHttpPublicUrl(rawAuth.publicUrl, "http.auth.publicUrl");
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  checkBoolean(rawAuth, "protectHealth", "http.auth", errors);
  checkStringArray(rawAuth, "bearerTokens", "http.auth", errors);

  let hasOAuthActive = false;
  let oauthExplicitlyDisabled = false;
  let oauthSecretPlaceholderUsed = false;

  const rawEnvOAuthClientId = process.env.PI_MCP_OAUTH_CLIENT_ID;
  const rawEnvOAuthClientSecret = process.env.PI_MCP_OAUTH_CLIENT_SECRET;
  const hasRawEnvClientId = rawEnvOAuthClientId !== undefined && rawEnvOAuthClientId.length > 0;
  const hasRawEnvClientSecret = rawEnvOAuthClientSecret !== undefined && rawEnvOAuthClientSecret.length > 0;
  const trimmedEnvClientId = rawEnvOAuthClientId?.trim();
  const hasEnvOAuthClient = Boolean(trimmedEnvClientId && hasRawEnvClientSecret);

  if (hasRawEnvClientId && (!trimmedEnvClientId || trimmedEnvClientId.length === 0)) {
    errors.push("Invalid PI_MCP_OAUTH_CLIENT_ID: must be a non-empty string");
  }

  if ("oauth" in rawAuth) {
    if (!isPlainObject(rawAuth.oauth)) {
      errors.push("Invalid type for http.auth.oauth: expected object");
    } else {
      const oauth = rawAuth.oauth;
      oauthExplicitlyDisabled = oauth.enabled === false;
      checkUnknownKeys(
        oauth,
        new Set(["enabled", "tokenEndpointPath", "tokenTtlSeconds", "signingSecret", "clients"]),
        "http.auth.oauth",
        errors,
      );
      checkBoolean(oauth, "enabled", "http.auth.oauth", errors);
      checkString(oauth, "tokenEndpointPath", "http.auth.oauth", errors);
      checkIntegerRange(oauth, "tokenTtlSeconds", "http.auth.oauth", 1, undefined, errors);
      checkString(oauth, "signingSecret", "http.auth.oauth", errors);

      const tokenEndpointPath = normalizeEndpointPath(oauth.tokenEndpointPath, "/oauth/token");
      const mcpPath = normalizeEndpointPath(httpObj.path, "/mcp");

      let clientCount = 0;
      if ("clients" in oauth) {
        if (!Array.isArray(oauth.clients)) {
          errors.push("Invalid type for http.auth.oauth.clients: expected array");
        } else {
          const seenIds = new Set<string>();
          for (let i = 0; i < oauth.clients.length; i++) {
            const client = oauth.clients[i];
            const prefix = `http.auth.oauth.clients[${i}]`;
            if (!isPlainObject(client)) {
              errors.push(`Invalid type for ${prefix}: expected object`);
              continue;
            }
            checkUnknownKeys(client, new Set(["clientId", "clientSecret", "scopes"]), prefix, errors);
            if (!("clientId" in client)) {
              errors.push(`Missing required key: ${prefix}.clientId`);
            } else {
              checkString(client, "clientId", prefix, errors);
            }
            if (!("clientSecret" in client)) {
              errors.push(`Missing required key: ${prefix}.clientSecret`);
            } else {
              checkString(client, "clientSecret", prefix, errors);
              if (extractPlaceholderName(client.clientSecret) === "PI_MCP_OAUTH_CLIENT_SECRET") {
                oauthSecretPlaceholderUsed = true;
              }
            }
            checkStringArray(client, "scopes", prefix, errors);
            if (Array.isArray(client.scopes)) {
              for (let j = 0; j < client.scopes.length; j++) {
                const scopeVal = client.scopes[j];
                if (typeof scopeVal === "string" && /\s/.test(scopeVal.trim())) {
                  errors.push(
                    `Invalid item at ${prefix}.scopes[${j}]: scope tokens must not contain whitespace`,
                  );
                }
              }
            }

            if (typeof client.clientId === "string" && client.clientId.trim().length > 0) {
              const id = client.clientId.trim();
              if (seenIds.has(id)) {
                errors.push(`Duplicate clientId at ${prefix}.clientId: ${id}`);
              } else {
                seenIds.add(id);
                clientCount++;
              }
            }
          }
        }
      }

      const oauthActive = typeof oauth.enabled === "boolean" ? oauth.enabled : clientCount > 0 || hasEnvOAuthClient;
      hasOAuthActive = oauthActive && (clientCount > 0 || hasEnvOAuthClient);
      const publicUrlStr = typeof rawAuth.publicUrl === "string" ? rawAuth.publicUrl.trim() : undefined;
      if (oauthActive) {
        if (!isSafeLiteralUrlPath(tokenEndpointPath)) {
          errors.push(
            `Invalid value for http.auth.oauth.tokenEndpointPath: "${tokenEndpointPath}" must be a literal URL path`,
          );
        } else if (isConflictingOAuthTokenRoute(tokenEndpointPath, mcpPath, publicUrlStr)) {
          errors.push(
            `Invalid value for http.auth.oauth.tokenEndpointPath: "${tokenEndpointPath}" conflicts with reserved server routes`,
          );
        }
        const envSigningSecret = process.env.PI_MCP_OAUTH_SIGNING_SECRET;
        if (envSigningSecret && envSigningSecret.length > 0) {
          if (Buffer.byteLength(envSigningSecret, "utf8") < MIN_HMAC_SIGNING_SECRET_BYTES) {
            errors.push(
              `Invalid OAuth signingSecret: must be at least ${MIN_HMAC_SIGNING_SECRET_BYTES} bytes (256 bits) for HS256`,
            );
          }
        } else if (
          typeof oauth.signingSecret === "string" &&
          oauth.signingSecret.trim().length > 0 &&
          !isEnvPlaceholder(oauth.signingSecret) &&
          Buffer.byteLength(oauth.signingSecret, "utf8") < MIN_HMAC_SIGNING_SECRET_BYTES
        ) {
          errors.push(
            `Invalid value for http.auth.oauth.signingSecret: must be at least ${MIN_HMAC_SIGNING_SECRET_BYTES} bytes (256 bits) for HS256`,
          );
        }
      }
      if (oauth.enabled === true && clientCount === 0 && !hasEnvOAuthClient) {
        errors.push(
          "http.auth.oauth.enabled is true without configured clients; set http.auth.oauth.clients or PI_MCP_OAUTH_CLIENT_ID / PI_MCP_OAUTH_CLIENT_SECRET.",
        );
      }
      if (
        oauthActive &&
        typeof httpObj.host === "string" &&
        httpObj.host !== "127.0.0.1" &&
        httpObj.host !== "localhost" &&
        httpObj.host !== "::1" &&
        (typeof rawAuth.publicUrl !== "string" || !rawAuth.publicUrl.trim().startsWith("https://"))
      ) {
        warnings.push(
          "http.auth.oauth is active on a non-localhost host without an https:// http.auth.publicUrl; OAuth 2.1 clients require HTTPS behind a reverse proxy for remote deployments.",
        );
      }
    }
  } else {
    hasOAuthActive = hasEnvOAuthClient;
  }

  if (
    (hasRawEnvClientId && !hasRawEnvClientSecret) ||
    (!hasRawEnvClientId && hasRawEnvClientSecret && (oauthExplicitlyDisabled || !oauthSecretPlaceholderUsed))
  ) {
    errors.push("Both PI_MCP_OAUTH_CLIENT_ID and PI_MCP_OAUTH_CLIENT_SECRET must be set together");
  }

  let hasApiKeyActive = Boolean(process.env.PI_MCP_API_KEY?.trim());
  const envApiKeyHeader = process.env.PI_MCP_API_KEY_HEADER;
  if (envApiKeyHeader !== undefined && envApiKeyHeader.trim().length > 0 && !HTTP_HEADER_NAME_REGEX.test(envApiKeyHeader.trim())) {
    errors.push(`Invalid API key header name in PI_MCP_API_KEY_HEADER "${envApiKeyHeader}": must be a valid HTTP header token`);
  }
  if ("apiKeys" in rawAuth) {
    if (!isPlainObject(rawAuth.apiKeys)) {
      errors.push("Invalid type for http.auth.apiKeys: expected object");
    } else {
      const apiKeys = rawAuth.apiKeys;
      checkUnknownKeys(apiKeys, new Set(["header", "keys"]), "http.auth.apiKeys", errors);
      checkString(apiKeys, "header", "http.auth.apiKeys", errors);
      if (typeof apiKeys.header === "string" && apiKeys.header.trim().length > 0) {
        if (!HTTP_HEADER_NAME_REGEX.test(apiKeys.header.trim())) {
          errors.push(
            `Invalid value for http.auth.apiKeys.header: "${apiKeys.header}" must be a valid HTTP header token`,
          );
        }
      }
      checkStringArray(apiKeys, "keys", "http.auth.apiKeys", errors);
      const hasConfigKeys = Array.isArray(apiKeys.keys) && apiKeys.keys.length > 0;
      if (!hasConfigKeys && !process.env.PI_MCP_API_KEY?.trim()) {
        errors.push("http.auth.apiKeys is configured but no API keys are set (set http.auth.apiKeys.keys or PI_MCP_API_KEY)");
      }
      hasApiKeyActive = hasConfigKeys || Boolean(process.env.PI_MCP_API_KEY?.trim());
    }
  }

  const rawEnvBasicUser = process.env.PI_MCP_BASIC_USERNAME;
  const rawEnvBasicPass = process.env.PI_MCP_BASIC_PASSWORD;
  const hasRawEnvBasicUser = rawEnvBasicUser !== undefined && rawEnvBasicUser.length > 0;
  const hasRawEnvBasicPass = rawEnvBasicPass !== undefined && rawEnvBasicPass.length > 0;
  const trimmedEnvBasicUser = rawEnvBasicUser?.trim();
  if (hasRawEnvBasicUser && (!trimmedEnvBasicUser || trimmedEnvBasicUser.includes(":"))) {
    errors.push('Invalid PI_MCP_BASIC_USERNAME: must be non-empty and must not contain ":"');
  }
  let hasBasicActive = Boolean(trimmedEnvBasicUser && hasRawEnvBasicPass);
  let basicPassPlaceholderUsed = false;
  if ("basic" in rawAuth) {
    if (!Array.isArray(rawAuth.basic)) {
      errors.push("Invalid type for http.auth.basic: expected array");
    } else {
      const seenUsers = new Set<string>();
      for (let i = 0; i < rawAuth.basic.length; i++) {
        const entry = rawAuth.basic[i];
        const prefix = `http.auth.basic[${i}]`;
        if (!isPlainObject(entry)) {
          errors.push(`Invalid type for ${prefix}: expected object`);
          continue;
        }
        checkUnknownKeys(entry, new Set(["username", "password"]), prefix, errors);
        if (!("username" in entry)) {
          errors.push(`Missing required key: ${prefix}.username`);
        } else {
          checkString(entry, "username", prefix, errors);
          if (typeof entry.username === "string" && entry.username.includes(":")) {
            errors.push(`Invalid value for ${prefix}.username: must not contain ":"`);
          }
        }
        if (!("password" in entry)) {
          errors.push(`Missing required key: ${prefix}.password`);
        } else {
          checkString(entry, "password", prefix, errors);
          if (extractPlaceholderName(entry.password) === "PI_MCP_BASIC_PASSWORD") {
            basicPassPlaceholderUsed = true;
          }
        }
        if (typeof entry.username === "string" && entry.username.trim().length > 0) {
          const user = entry.username.trim();
          if (seenUsers.has(user)) {
            errors.push(`Duplicate username at ${prefix}.username: ${user}`);
          } else {
            seenUsers.add(user);
          }
        }
      }
      if (rawAuth.basic.length > 0) {
        hasBasicActive = true;
      }
    }
  }
  if (
    (hasRawEnvBasicUser && !hasRawEnvBasicPass) ||
    (!hasRawEnvBasicUser && hasRawEnvBasicPass && !basicPassPlaceholderUsed)
  ) {
    errors.push("Both PI_MCP_BASIC_USERNAME and PI_MCP_BASIC_PASSWORD must be set together");
  }

  const hasBearerActive =
    (Array.isArray(rawAuth.bearerTokens) && rawAuth.bearerTokens.length > 0) ||
    Boolean(process.env.PI_MCP_BEARER_TOKEN?.trim());
  const hasAnyActiveMethod = hasOAuthActive || hasBearerActive || hasApiKeyActive || hasBasicActive;
  if (rawAuth.protectHealth === true && !hasAnyActiveMethod) {
    errors.push("http.auth.protectHealth is true, but no authentication methods are configured");
  }
  if (!oauthExplicitlyDisabled && !hasAnyActiveMethod) {
    errors.push(
      "http.auth is configured but no authentication methods are active; configure oauth clients, bearerTokens, apiKeys, or basic auth (or remove http.auth)",
    );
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
    new Set([
      "$schema",
      "serverName",
      "cwd",
      "pluginsDir",
      "modelContext",
      "bash",
      "outputLimits",
      "plugins",
      "skills",
      "http",
    ]),
    "",
    errors,
  );
  checkString(parsed, "$schema", "", errors);
  checkString(parsed, "serverName", "", errors);
  if (typeof parsed.serverName === "string" && CONTROL_CHAR_REGEX.test(parsed.serverName)) {
    errors.push("Invalid value for serverName: must not contain control characters");
  }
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

  if ("skills" in parsed) {
    if (!isPlainObject(parsed.skills)) {
      errors.push("Invalid type for skills: expected object");
    } else {
      const skills = parsed.skills;
      checkUnknownKeys(
        skills,
        new Set([
          "enabled",
          "includeDefaultPaths",
          "includeProjectSkills",
          "paths",
          "maxDescriptionChars",
          "maxSupportFiles",
        ]),
        "skills",
        errors,
      );
      checkBoolean(skills, "enabled", "skills", errors);
      checkBoolean(skills, "includeDefaultPaths", "skills", errors);
      checkBoolean(skills, "includeProjectSkills", "skills", errors);
      checkStringArray(skills, "paths", "skills", errors);
      checkIntegerRange(skills, "maxDescriptionChars", "skills", 1, undefined, errors);
      checkIntegerRange(skills, "maxSupportFiles", "skills", 0, undefined, errors);
    }
  }

  if ("http" in parsed) {
    if (!isPlainObject(parsed.http)) {
      errors.push("Invalid type for http: expected object");
    } else {
      const http = parsed.http;
      checkUnknownKeys(http, new Set(["host", "port", "path", "stateless", "allowedHosts", "auth"]), "http", errors);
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

      if ("auth" in http) {
        validateHttpAuthObject(http.auth, http, errors, warnings);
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
    serverName: defaults.serverName,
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
    skills: {
      enabled: defaults.skills.enabled,
      includeDefaultPaths: defaults.skills.includeDefaultPaths,
      includeProjectSkills: defaults.skills.includeProjectSkills,
      paths: [],
      maxDescriptionChars: defaults.skills.maxDescriptionChars,
      maxSupportFiles: defaults.skills.maxSupportFiles,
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
