import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { Express, NextFunction, Request, Response } from "express";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import {
  DEFAULT_SERVER_NAME,
  HTTP_HEADER_NAME_REGEX,
  type HttpAuthConfig,
  type HttpServerConfig,
  isConflictingOAuthTokenRoute,
  isSafeLiteralUrlPath,
  MIN_HMAC_SIGNING_SECRET_BYTES,
  normalizeHttpPublicUrl,
  normalizeServerName,
  type OAuthClientConfig,
  summarizeHttpAuthMethods,
} from "./config.js";

const MAX_TOKEN_BODY_BYTES = 64 * 1024;

export interface AuthenticatedRequest extends Request {
  auth?: AuthInfo;
}

export type AuthAttemptResult =
  | {
      authenticated: true;
      authInfo: AuthInfo;
      principalKey: string;
      method: "oauth" | "bearer" | "api-key" | "basic";
    }
  | {
      authenticated: false;
      hadCredentials: boolean;
      reason: string;
    };

export interface HttpAuthController {
  readonly enabled: boolean;
  readonly oauthEnabled: boolean;
  readonly methods: string[];
  readonly protectHealth: boolean;
  readonly ephemeralSigningSecret: boolean;
  installDiscoveryAndTokenRoutes: (app: Express, getFallbackBaseUrl: () => string) => void;
  authenticateRequest: (req: Request) => AuthAttemptResult;
  requireAuthMiddleware: (req: Request, res: Response, next: NextFunction) => void;
  getPrincipalKey: (req: Request) => string | undefined;
}

interface ResolvedOAuthUrls {
  baseUrl: string;
  issuerUrl: string;
  resourceUrl: string;
  tokenEndpointUrl: string;
  authorizationEndpointUrl: string;
  resourceMetadataUrl: string;
}

function sha256Buffer(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256Buffer(a), sha256Buffer(b));
}

function secretFingerprint(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex").slice(0, 12);
}

function comparableResource(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) {
    return undefined;
  }
  const hashIndex = value.indexOf("#");
  const withoutFragment = hashIndex === -1 ? value : value.slice(0, hashIndex);
  return withoutFragment.replace(/\/+$/, "");
}

function normalizeHeaderString(value: string | string[] | undefined): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && value.length === 1) {
    return value[0];
  }
  return undefined;
}

function resolveBaseUrl(req: Request, authConfig: HttpAuthConfig | undefined, getFallbackBaseUrl: () => string): string {
  if (authConfig?.publicUrl) {
    return authConfig.publicUrl;
  }
  const hostHeader = normalizeHeaderString(req.headers.host);
  if (hostHeader && hostHeader.trim().length > 0) {
    const encrypted = Boolean((req.socket as { encrypted?: boolean } | undefined)?.encrypted);
    const protocol = encrypted ? "https" : "http";
    return `${protocol}://${hostHeader.trim()}`;
  }
  return getFallbackBaseUrl();
}

function resolveServerUrls(
  req: Request,
  httpConfig: HttpServerConfig,
  authConfig: HttpAuthConfig | undefined,
  getFallbackBaseUrl: () => string,
): ResolvedOAuthUrls {
  const baseUrl = resolveBaseUrl(req, authConfig, getFallbackBaseUrl);
  const mcpPath = httpConfig.path.startsWith("/") ? httpConfig.path : `/${httpConfig.path}`;
  const tokenPath = authConfig?.oauth.tokenEndpointPath ?? "/oauth/token";
  const resourceUrl = `${baseUrl}${mcpPath}`;
  const resourceParsed = new URL(resourceUrl);
  const resourcePath = resourceParsed.pathname === "/" ? "" : resourceParsed.pathname.replace(/\/+$/, "");

  return {
    baseUrl,
    issuerUrl: baseUrl,
    resourceUrl,
    tokenEndpointUrl: `${baseUrl}${tokenPath}`,
    authorizationEndpointUrl: `${baseUrl}/oauth/authorize`,
    resourceMetadataUrl: `${resourceParsed.origin}/.well-known/oauth-protected-resource${resourcePath}`,
  };
}

function signHs256Jwt(payload: Record<string, unknown>, secret: Buffer): string {
  const header = { alg: "HS256", typ: "JWT" };
  const headerB64 = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signingInput = `${headerB64}.${payloadB64}`;
  const signatureB64 = createHmac("sha256", secret).update(signingInput, "utf8").digest("base64url");
  return `${signingInput}.${signatureB64}`;
}

interface VerifiedJwtClaims {
  clientId: string;
  scopes: string[];
  expiresAt: number;
  iss?: string;
  aud?: string;
}

function verifyHs256Jwt(
  token: string,
  secret: Buffer,
  clientsById: Map<string, OAuthClientConfig>,
  expectedUrls: ResolvedOAuthUrls,
): VerifiedJwtClaims | undefined {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return undefined;
  }
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) {
    return undefined;
  }

  let header: unknown;
  try {
    header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (!header || typeof header !== "object" || (header as { alg?: unknown }).alg !== "HS256") {
    return undefined;
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  const expectedSig = createHmac("sha256", secret).update(signingInput, "utf8").digest();
  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(sigB64, "base64url");
  } catch {
    return undefined;
  }
  if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
    return undefined;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }

  const claims = payload as Record<string, unknown>;
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp <= nowSec) {
    return undefined;
  }
  if (typeof claims.client_id !== "string" || claims.client_id.length === 0) {
    return undefined;
  }

  const client = clientsById.get(claims.client_id);
  if (!client) {
    return undefined;
  }

  if (typeof claims.iss !== "string" || comparableResource(claims.iss) !== comparableResource(expectedUrls.issuerUrl)) {
    return undefined;
  }
  if (typeof claims.aud !== "string" || comparableResource(claims.aud) !== comparableResource(expectedUrls.resourceUrl)) {
    return undefined;
  }

  const tokenScopes =
    typeof claims.scope === "string"
      ? claims.scope
          .split(/\s+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

  if (client.scopes && client.scopes.length > 0 && tokenScopes.length > 0) {
    const allowed = new Set(client.scopes);
    if (tokenScopes.some((s) => !allowed.has(s))) {
      return undefined;
    }
  }

  return {
    clientId: client.clientId,
    scopes: tokenScopes,
    expiresAt: claims.exp,
    iss: typeof claims.iss === "string" ? claims.iss : undefined,
    aud: typeof claims.aud === "string" ? claims.aud : undefined,
  };
}

function parseBasicAuthorization(headerValue: string): { username: string; password: string } | undefined {
  const spaceIndex = headerValue.indexOf(" ");
  if (spaceIndex === -1) {
    return undefined;
  }
  const scheme = headerValue.slice(0, spaceIndex);
  if (scheme.toLowerCase() !== "basic") {
    return undefined;
  }
  const encoded = headerValue.slice(spaceIndex + 1).trim();
  if (!encoded) {
    return undefined;
  }
  let decoded: string;
  try {
    decoded = Buffer.from(encoded, "base64").toString("utf8");
  } catch {
    return undefined;
  }
  const colonIndex = decoded.indexOf(":");
  if (colonIndex === -1) {
    return undefined;
  }
  return {
    username: decoded.slice(0, colonIndex),
    password: decoded.slice(colonIndex + 1),
  };
}

function parseBearerAuthorization(headerValue: string): string | undefined {
  const spaceIndex = headerValue.indexOf(" ");
  if (spaceIndex === -1) {
    return undefined;
  }
  const scheme = headerValue.slice(0, spaceIndex);
  if (scheme.toLowerCase() !== "bearer") {
    return undefined;
  }
  const token = headerValue.slice(spaceIndex + 1).trim();
  return token.length > 0 ? token : undefined;
}

function tryDecodeUriComponent(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, "%20"));
  } catch {
    return value;
  }
}

async function readTokenRequestParams(req: Request): Promise<Record<string, string>> {
  if (req.body !== undefined) {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
      throw new Error("INVALID_TOKEN_BODY");
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.body as Record<string, unknown>)) {
      if (typeof v === "string") {
        out[k] = v;
      }
    }
    return out;
  }

  if (req.readableEnded || req.complete) {
    return {};
  }

  let settled = false;
  const rawText = await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.length;
      if (totalBytes > MAX_TOKEN_BODY_BYTES) {
        settled = true;
        req.off("data", onData);
        // Drain incoming request data without buffering so the HTTP error response can flush cleanly.
        req.resume();
        reject(new Error("TOKEN_BODY_TOO_LARGE"));
        return;
      }
      chunks.push(buf);
    };
    req.on("data", onData);
    req.once("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });

  const params = new URLSearchParams(rawText);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

function setCorsHeaders(res: Response): void {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, MCP-Protocol-Version, Mcp-Session-Id");
}

function sendOAuthError(res: Response, status: number, error: string, errorDescription: string): void {
  res.status(status).json({
    error,
    error_description: errorDescription,
  });
}

function authenticateOAuthClient(
  clientMap: Map<string, OAuthClientConfig>,
  clientId: string,
  clientSecret: string,
): OAuthClientConfig | undefined {
  const client = clientMap.get(clientId);
  if (!client) {
    return undefined;
  }
  return safeEqual(client.clientSecret, clientSecret) ? client : undefined;
}

function escapeHeaderQuotedValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** Creates an HTTP multi-auth & built-in OAuth 2.0 client_credentials controller for startHttpServer. */
export function createHttpAuthController(
  httpConfig: HttpServerConfig,
  serverName = DEFAULT_SERVER_NAME,
): HttpAuthController {
  const resolvedServerName = normalizeServerName(serverName, "serverName");
  const quotedRealm = escapeHeaderQuotedValue(resolvedServerName);
  const rawAuthConfig = httpConfig.auth;
  const normalizedPublicUrl = rawAuthConfig?.publicUrl
    ? normalizeHttpPublicUrl(rawAuthConfig.publicUrl, "http.auth.publicUrl")
    : undefined;
  const authConfig = rawAuthConfig ? { ...rawAuthConfig, publicUrl: normalizedPublicUrl } : undefined;
  const methods = summarizeHttpAuthMethods(authConfig);
  const oauthEnabled = Boolean(authConfig?.oauth.enabled && authConfig.oauth.clients.length > 0);

  if (authConfig?.oauth.enabled && authConfig.oauth.clients.length === 0) {
    throw new Error(
      "http.auth.oauth is enabled but no OAuth clients are configured (set http.auth.oauth.clients or PI_MCP_OAUTH_CLIENT_ID / PI_MCP_OAUTH_CLIENT_SECRET)",
    );
  }
  if (oauthEnabled && authConfig) {
    if (!isSafeLiteralUrlPath(authConfig.oauth.tokenEndpointPath)) {
      throw new Error(
        `Invalid http.auth.oauth.tokenEndpointPath: "${authConfig.oauth.tokenEndpointPath}" must be a literal URL path`,
      );
    }
    if (isConflictingOAuthTokenRoute(authConfig.oauth.tokenEndpointPath, httpConfig.path, authConfig.publicUrl)) {
      throw new Error(
        `Invalid http.auth.oauth.tokenEndpointPath: "${authConfig.oauth.tokenEndpointPath}" conflicts with reserved server routes`,
      );
    }
    if (
      authConfig.oauth.signingSecret !== undefined &&
      Buffer.byteLength(authConfig.oauth.signingSecret, "utf8") < MIN_HMAC_SIGNING_SECRET_BYTES
    ) {
      throw new Error(
        `Invalid OAuth signingSecret: must be at least ${MIN_HMAC_SIGNING_SECRET_BYTES} bytes (256 bits) for HS256`,
      );
    }
    for (const client of authConfig.oauth.clients) {
      if (client.scopes?.some((s) => /\s/.test(s))) {
        throw new Error(`Invalid scope for OAuth client "${client.clientId}": scope tokens must not contain whitespace`);
      }
    }
  }
  if (authConfig?.apiKeys) {
    if (!HTTP_HEADER_NAME_REGEX.test(authConfig.apiKeys.header.trim())) {
      throw new Error(
        `Invalid http.auth.apiKeys.header "${authConfig.apiKeys.header}": must be a valid HTTP header token`,
      );
    }
    if (authConfig.apiKeys.keys.length === 0) {
      throw new Error("http.auth.apiKeys is configured but no API keys are set");
    }
  }

  const enabled = methods.length > 0;
  if (authConfig?.protectHealth && !enabled) {
    throw new Error("http.auth.protectHealth is true, but no authentication methods are configured");
  }
  const protectHealth = Boolean(enabled && authConfig?.protectHealth);

  const clientsById = new Map<string, OAuthClientConfig>();
  if (oauthEnabled && authConfig) {
    for (const client of authConfig.oauth.clients) {
      clientsById.set(client.clientId, client);
    }
  }

  const ephemeralSigningSecret = Boolean(oauthEnabled && !authConfig?.oauth.signingSecret);
  const signingSecret = oauthEnabled
    ? authConfig?.oauth.signingSecret
      ? Buffer.from(authConfig.oauth.signingSecret, "utf8")
      : randomBytes(32)
    : Buffer.alloc(0);

  const bearerTokens = (authConfig?.bearerTokens ?? []).map((t) => t.trim()).filter(Boolean);
  const apiKeyHeader = authConfig?.apiKeys?.header.toLowerCase() ?? "x-api-key";
  const apiKeys = (authConfig?.apiKeys?.keys ?? []).map((k) => k.trim()).filter(Boolean);
  const basicUsers = authConfig?.basic ?? [];

  let fallbackBaseUrlGetter: () => string = () => {
    const host = httpConfig.host === "0.0.0.0" ? "127.0.0.1" : httpConfig.host;
    return `http://${host}:${httpConfig.port}`;
  };

  const authenticateRequest = (req: Request): AuthAttemptResult => {
    if (!enabled) {
      return {
        authenticated: true,
        authInfo: { token: "", clientId: "anonymous", scopes: [] },
        principalKey: "anonymous",
        method: "bearer",
      };
    }

    let hadCredentials = false;

    // 1. Check API Key header if configured
    if (apiKeys.length > 0) {
      const apiKeyRaw = normalizeHeaderString(req.headers[apiKeyHeader]);
      if (apiKeyRaw && apiKeyRaw.trim().length > 0) {
        hadCredentials = true;
        const candidate = apiKeyRaw.trim();
        for (const allowedKey of apiKeys) {
          if (safeEqual(candidate, allowedKey)) {
            const fp = secretFingerprint(allowedKey);
            const clientId = `api-key:${fp}`;
            return {
              authenticated: true,
              method: "api-key",
              principalKey: clientId,
              authInfo: {
                token: candidate,
                clientId,
                scopes: [],
                extra: { authMethod: "api-key", principalKey: clientId },
              },
            };
          }
        }
      }
    }

    // 2. Check Authorization header (Bearer or Basic)
    const authHeader = normalizeHeaderString(req.headers.authorization);
    if (authHeader && authHeader.trim().length > 0) {
      const trimmedAuth = authHeader.trim();
      const bearerToken = parseBearerAuthorization(trimmedAuth);
      if (bearerToken) {
        hadCredentials = true;

        // 2a. Static Bearer tokens
        for (const allowedToken of bearerTokens) {
          if (safeEqual(bearerToken, allowedToken)) {
            const fp = secretFingerprint(allowedToken);
            const clientId = `bearer:${fp}`;
            return {
              authenticated: true,
              method: "bearer",
              principalKey: clientId,
              authInfo: {
                token: bearerToken,
                clientId,
                scopes: [],
                extra: { authMethod: "bearer", principalKey: clientId },
              },
            };
          }
        }

        // 2b. OAuth client_credentials JWT
        if (oauthEnabled) {
          const urls = resolveServerUrls(req, httpConfig, authConfig, fallbackBaseUrlGetter);
          const verified = verifyHs256Jwt(bearerToken, signingSecret, clientsById, urls);
          if (verified) {
            const principalKey = `oauth:${verified.clientId}`;
            return {
              authenticated: true,
              method: "oauth",
              principalKey,
              authInfo: {
                token: bearerToken,
                clientId: verified.clientId,
                scopes: verified.scopes,
                expiresAt: verified.expiresAt,
                resource: new URL(urls.resourceUrl),
                extra: { authMethod: "oauth-client-credentials", principalKey },
              },
            };
          }
        }
      } else if (basicUsers.length > 0) {
        const parsedBasic = parseBasicAuthorization(trimmedAuth);
        if (parsedBasic) {
          hadCredentials = true;
          for (const user of basicUsers) {
            if (safeEqual(parsedBasic.username, user.username) && safeEqual(parsedBasic.password, user.password)) {
              const principalKey = `basic:${user.username}`;
              return {
                authenticated: true,
                method: "basic",
                principalKey,
                authInfo: {
                  token: trimmedAuth,
                  clientId: principalKey,
                  scopes: [],
                  extra: { authMethod: "basic", principalKey },
                },
              };
            }
          }
        } else if (trimmedAuth.toLowerCase().startsWith("basic ") || trimmedAuth.toLowerCase().startsWith("bearer ")) {
          hadCredentials = true;
        } else {
          hadCredentials = true;
        }
      } else {
        hadCredentials = true;
      }
    }

    return {
      authenticated: false,
      hadCredentials,
      reason: hadCredentials ? "Invalid or expired authentication credentials" : "Authentication required",
    };
  };

  const requireAuthMiddleware = (req: Request, res: Response, next: NextFunction): void => {
    if (!enabled) {
      next();
      return;
    }

    const result = authenticateRequest(req);
    if (result.authenticated) {
      (req as AuthenticatedRequest).auth = result.authInfo;
      next();
      return;
    }

    const urls = resolveServerUrls(req, httpConfig, authConfig, fallbackBaseUrlGetter);
    if (oauthEnabled || bearerTokens.length > 0) {
      const parts = [`Bearer realm="${quotedRealm}"`];
      if (result.hadCredentials) {
        parts.push(`error="invalid_token"`, `error_description="${escapeHeaderQuotedValue(result.reason)}"`);
      }
      if (oauthEnabled) {
        parts.push(`resource_metadata="${escapeHeaderQuotedValue(urls.resourceMetadataUrl)}"`);
      }
      res.append("WWW-Authenticate", parts.join(", "));
    }
    if (basicUsers.length > 0) {
      res.append("WWW-Authenticate", `Basic realm="${quotedRealm}"`);
    }

    res.status(401).json({
      error: result.hadCredentials ? "invalid_token" : "unauthorized",
      error_description: result.reason,
    });
  };

  const installDiscoveryAndTokenRoutes = (app: Express, getFallbackBaseUrl: () => string): void => {
    fallbackBaseUrlGetter = getFallbackBaseUrl;

    if (!oauthEnabled || !authConfig) {
      return;
    }

    const mcpPath = httpConfig.path.startsWith("/") ? httpConfig.path : `/${httpConfig.path}`;
    const prmSuffix = mcpPath === "/" ? "" : mcpPath.replace(/\/+$/, "");
    const publicPrefixPath = authConfig.publicUrl ? new URL(authConfig.publicUrl).pathname.replace(/\/+$/, "") : "";
    const prmPaths = Array.from(
      new Set([
        `/.well-known/oauth-protected-resource${publicPrefixPath}${prmSuffix}`,
        ...(publicPrefixPath && prmSuffix ? [`/.well-known/oauth-protected-resource${publicPrefixPath}`] : []),
        `/.well-known/oauth-protected-resource${prmSuffix}`,
        "/.well-known/oauth-protected-resource",
      ]),
    );

    for (const prmPath of prmPaths) {
      app.options(prmPath, (_req, res) => {
        setCorsHeaders(res);
        res.status(204).end();
      });
      app.get(prmPath, (req, res) => {
        setCorsHeaders(res);
        const urls = resolveServerUrls(req, httpConfig, authConfig, fallbackBaseUrlGetter);
        res.status(200).json({
          resource: urls.resourceUrl,
          authorization_servers: [urls.issuerUrl],
          bearer_methods_supported: ["header"],
          resource_name: resolvedServerName,
        });
      });
    }

    const asMetadataPaths = Array.from(
      new Set([`/.well-known/oauth-authorization-server${publicPrefixPath}`, "/.well-known/oauth-authorization-server"]),
    );
    for (const asMetadataPath of asMetadataPaths) {
      app.options(asMetadataPath, (_req, res) => {
        setCorsHeaders(res);
        res.status(204).end();
      });
      app.get(asMetadataPath, (req, res) => {
        setCorsHeaders(res);
        const urls = resolveServerUrls(req, httpConfig, authConfig, fallbackBaseUrlGetter);
        res.status(200).json({
          issuer: urls.issuerUrl,
          authorization_endpoint: urls.authorizationEndpointUrl,
          token_endpoint: urls.tokenEndpointUrl,
          response_types_supported: [],
          grant_types_supported: ["client_credentials"],
          token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
        });
      });
    }

    const authorizePaths = Array.from(new Set([`${publicPrefixPath}/oauth/authorize`, "/oauth/authorize"]));
    for (const authorizePath of authorizePaths) {
      app.get(authorizePath, (_req, res) => {
        setCorsHeaders(res);
        sendOAuthError(
          res,
          400,
          "unsupported_response_type",
          "Interactive authorization is not supported; use grant_type=client_credentials at the token endpoint",
        );
      });
    }

    const tokenPath = authConfig.oauth.tokenEndpointPath;
    const prefixedTokenPath = publicPrefixPath ? `${publicPrefixPath}${tokenPath}` : tokenPath;
    const tokenPaths = Array.from(
      new Set(
        prefixedTokenPath !== mcpPath && prefixedTokenPath !== "/health"
          ? [tokenPath, prefixedTokenPath]
          : [tokenPath],
      ),
    );
    for (const routeTokenPath of tokenPaths) {
      app.options(routeTokenPath, (_req, res) => {
        setCorsHeaders(res);
        res.status(204).end();
      });

      app.post(routeTokenPath, async (req, res) => {
        setCorsHeaders(res);
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Pragma", "no-cache");

        let params: Record<string, string>;
        try {
          params = await readTokenRequestParams(req);
        } catch (err) {
          const isTooLarge = err instanceof Error && err.message === "TOKEN_BODY_TOO_LARGE";
          if (isTooLarge) {
            res.setHeader("Connection", "close");
            sendOAuthError(res, 413, "invalid_request", "Request body too large");
          } else {
            sendOAuthError(res, 400, "invalid_request", "Invalid request body");
          }
          return;
        }

        const authHeader = normalizeHeaderString(req.headers.authorization)?.trim();
        const basicCreds = authHeader ? parseBasicAuthorization(authHeader) : undefined;
        const hasBodySecret = typeof params.client_secret === "string" && params.client_secret.length > 0;

        if (basicCreds && hasBodySecret) {
          sendOAuthError(res, 400, "invalid_request", "Multiple client authentication methods must not be combined");
          return;
        }

        let matchedClient: OAuthClientConfig | undefined;
        if (basicCreds) {
          if (
            params.client_id &&
            params.client_id !== basicCreds.username &&
            tryDecodeUriComponent(basicCreds.username) !== params.client_id
          ) {
            sendOAuthError(res, 400, "invalid_request", "client_id mismatch between Basic header and body");
            return;
          }
          matchedClient =
            authenticateOAuthClient(clientsById, basicCreds.username, basicCreds.password) ??
            authenticateOAuthClient(
              clientsById,
              tryDecodeUriComponent(basicCreds.username),
              tryDecodeUriComponent(basicCreds.password),
            );
          if (!matchedClient) {
            res.setHeader("WWW-Authenticate", `Basic realm="${quotedRealm}"`);
            sendOAuthError(res, 401, "invalid_client", "Invalid client_id or client_secret");
            return;
          }
        } else if (typeof params.client_id === "string" && params.client_id.length > 0 && hasBodySecret) {
          matchedClient = authenticateOAuthClient(clientsById, params.client_id, params.client_secret);
          if (!matchedClient) {
            sendOAuthError(res, 401, "invalid_client", "Invalid client_id or client_secret");
            return;
          }
        } else {
          res.setHeader("WWW-Authenticate", `Basic realm="${quotedRealm}"`);
          sendOAuthError(
            res,
            401,
            "invalid_client",
            "Client authentication required (client_secret_basic or client_secret_post)",
          );
          return;
        }

        if (!params.grant_type) {
          sendOAuthError(res, 400, "invalid_request", "Missing grant_type");
          return;
        }
        if (params.grant_type !== "client_credentials") {
          sendOAuthError(res, 400, "unsupported_grant_type", "Only grant_type=client_credentials is supported");
          return;
        }

        const urls = resolveServerUrls(req, httpConfig, authConfig, fallbackBaseUrlGetter);
        if (params.resource) {
          const requested = comparableResource(params.resource);
          const expectedResource = comparableResource(urls.resourceUrl);
          const expectedOrigin = comparableResource(urls.baseUrl);
          if (!requested || (requested !== expectedResource && requested !== expectedOrigin)) {
            sendOAuthError(res, 400, "invalid_target", "Requested resource does not match this MCP server");
            return;
          }
        }

        const requestedScopes = params.scope
          ? params.scope
              .split(/\s+/)
              .map((s) => s.trim())
              .filter(Boolean)
          : [];

        let grantedScopes: string[] = [];
        if (matchedClient.scopes && matchedClient.scopes.length > 0) {
          if (requestedScopes.length > 0) {
            const allowed = new Set(matchedClient.scopes);
            if (requestedScopes.some((s) => !allowed.has(s))) {
              sendOAuthError(res, 400, "invalid_scope", "Requested scope is not permitted for this client");
              return;
            }
            grantedScopes = requestedScopes;
          } else {
            grantedScopes = [...matchedClient.scopes];
          }
        } else if (requestedScopes.length > 0) {
          grantedScopes = requestedScopes;
        }

        const nowSec = Math.floor(Date.now() / 1000);
        const ttl = authConfig.oauth.tokenTtlSeconds;
        const accessToken = signHs256Jwt(
          {
            iss: urls.issuerUrl,
            sub: matchedClient.clientId,
            aud: urls.resourceUrl,
            client_id: matchedClient.clientId,
            ...(grantedScopes.length > 0 ? { scope: grantedScopes.join(" ") } : {}),
            iat: nowSec,
            exp: nowSec + ttl,
            jti: randomUUID(),
          },
          signingSecret,
        );

        res.status(200).json({
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: ttl,
          ...(grantedScopes.length > 0 ? { scope: grantedScopes.join(" ") } : {}),
        });
      });
    }
  };

  const getPrincipalKey = (req: Request): string | undefined => {
    const auth = (req as AuthenticatedRequest).auth;
    if (!auth) return undefined;
    const fromExtra = auth.extra?.principalKey;
    return typeof fromExtra === "string" ? fromExtra : auth.clientId;
  };

  return {
    enabled,
    oauthEnabled,
    methods,
    protectHealth,
    ephemeralSigningSecret,
    installDiscoveryAndTokenRoutes,
    authenticateRequest,
    requireAuthMiddleware,
    getPrincipalKey,
  };
}
