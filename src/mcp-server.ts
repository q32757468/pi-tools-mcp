import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  isInitializeRequest,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { DEFAULT_SERVER_NAME, type HttpServerConfig, normalizeServerName, PACKAGE_VERSION } from "./config.js";
import { createHttpAuthController, type HttpAuthController } from "./http-auth.js";
import type { PiToolRuntime } from "./runtime.js";

export const SERVER_INFO = {
  name: DEFAULT_SERVER_NAME,
  version: PACKAGE_VERSION,
};

export function createServerInfo(serverName?: string): { name: string; version: string } {
  return {
    name: serverName === undefined ? DEFAULT_SERVER_NAME : normalizeServerName(serverName, "serverName"),
    version: PACKAGE_VERSION,
  };
}

export function createMcpServer(runtime: PiToolRuntime): Server {
  const serverInfo = createServerInfo(runtime.config.serverName);
  const server = new Server(serverInfo, {
    capabilities: {
      tools: {
        listChanged: true,
      },
    },
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return {
      tools: runtime.listMcpTools(),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    return runtime.callMcpTool(request.params.name, args, extra.signal);
  });

  return server;
}

export async function runStdioServer(runtime: PiToolRuntime): Promise<void> {
  const server = createMcpServer(runtime);
  const transport = new StdioServerTransport();

  const unsubscribe = runtime.onToolsChanged(() => {
    void server.sendToolListChanged().catch(() => {});
  });

  let closed = false;
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    unsubscribe();
    await server.close().catch(() => {});
    await runtime.dispose().catch(() => {});
  };

  process.once("SIGINT", () => {
    void shutdown().finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void shutdown().finally(() => process.exit(0));
  });

  transport.onclose = () => {
    void shutdown();
  };

  await server.connect(transport);
}

export interface RunningHttpServer {
  url: string;
  port: number;
  host: string;
  path: string;
  authMethods: string[];
  close: () => Promise<void>;
}

interface HttpSessionEntry {
  server: Server;
  transport: StreamableHTTPServerTransport;
  unsubscribeTools: () => void;
  principalKey?: string;
}

function sendJsonRpcError(res: { status: (code: number) => { json: (body: unknown) => void } }, status: number, code: number, message: string): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
}

function verifySessionPrincipal(
  existing: HttpSessionEntry,
  req: Request,
  res: Response,
  authController: HttpAuthController,
): boolean {
  if (!authController.enabled || !existing.principalKey) {
    return true;
  }
  const currentPrincipal = authController.getPrincipalKey(req);
  if (currentPrincipal !== existing.principalKey) {
    sendJsonRpcError(res, 403, -32001, "Forbidden: session belongs to a different authenticated principal");
    return false;
  }
  return true;
}

export async function startHttpServer(
  runtime: PiToolRuntime,
  httpConfig: HttpServerConfig,
): Promise<RunningHttpServer> {
  const serverInfo = createServerInfo(runtime.config.serverName);
  const authController = createHttpAuthController(httpConfig, serverInfo.name);
  if (authController.ephemeralSigningSecret) {
    console.warn(
      "[pi-tools-mcp] Warning: http.auth.oauth.signingSecret is not set; generated an ephemeral per-process secret (issued tokens become invalid on restart).",
    );
  }

  const app = createMcpExpressApp({
    host: httpConfig.host,
    allowedHosts: httpConfig.allowedHosts,
  });

  const sessions = new Map<string, HttpSessionEntry>();
  const hostForUrl = httpConfig.host === "0.0.0.0" ? "127.0.0.1" : httpConfig.host;
  let actualPort = httpConfig.port;

  authController.installDiscoveryAndTokenRoutes(app, () => `http://${hostForUrl}:${actualPort}`);

  const sendHealth = (req: Request, res: Response) => {
    if (authController.enabled) {
      res.setHeader("Cache-Control", "no-store, private");
      res.setHeader("Pragma", "no-cache");
      res.vary("Authorization");
      if (httpConfig.auth?.apiKeys?.header) {
        res.vary(httpConfig.auth.apiKeys.header);
      }
    }
    const includeTools = !authController.enabled || authController.protectHealth || authController.authenticateRequest(req).authenticated;
    res.json({
      status: "ok",
      server: serverInfo,
      ...(includeTools ? { tools: runtime.listMcpTools().map((t) => t.name) } : {}),
    });
  };

  if (authController.protectHealth) {
    app.get("/health", authController.requireAuthMiddleware, sendHealth);
  } else {
    app.get("/health", sendHealth);
  }

  if (httpConfig.stateless) {
    app.post(httpConfig.path, authController.requireAuthMiddleware, async (req, res) => {
      const server = createMcpServer(runtime);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });

      res.on("close", () => {
        void transport.close().catch(() => {});
        void server.close().catch(() => {});
      });

      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (error) {
        console.error("[pi-tools-mcp] Error handling stateless HTTP request:", error);
        if (!res.headersSent) {
          sendJsonRpcError(res, 500, -32603, "Internal server error");
        }
      }
    });

    app.get(httpConfig.path, authController.requireAuthMiddleware, (_req, res) => {
      sendJsonRpcError(res, 405, -32000, "Method not allowed in stateless mode");
    });

    app.delete(httpConfig.path, authController.requireAuthMiddleware, (_req, res) => {
      sendJsonRpcError(res, 405, -32000, "Method not allowed in stateless mode");
    });
  } else {
    app.post(httpConfig.path, authController.requireAuthMiddleware, async (req, res) => {
      const sessionIdHeader = req.headers["mcp-session-id"];
      const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;

      try {
        if (sessionId) {
          const existing = sessions.get(sessionId);
          if (!existing) {
            sendJsonRpcError(res, 404, -32001, "Session not found");
            return;
          }
          if (!verifySessionPrincipal(existing, req, res, authController)) {
            return;
          }
          await existing.transport.handleRequest(req, res, req.body);
          return;
        }

        if (!isInitializeRequest(req.body)) {
          sendJsonRpcError(res, 400, -32000, "Bad Request: No valid session ID provided");
          return;
        }

        const principalKey = authController.getPrincipalKey(req);
        const server = createMcpServer(runtime);
        let entry: HttpSessionEntry | undefined;
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id) => {
            const unsubscribeTools = runtime.onToolsChanged(() => {
              void server.sendToolListChanged().catch(() => {});
            });
            entry = { server, transport, unsubscribeTools, principalKey };
            sessions.set(id, entry);
          },
        });

        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid) {
            const existing = sessions.get(sid);
            existing?.unsubscribeTools();
            sessions.delete(sid);
          } else {
            entry?.unsubscribeTools();
          }
          void server.close().catch(() => {});
        };

        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (error) {
        console.error("[pi-tools-mcp] Error handling HTTP POST request:", error);
        if (!res.headersSent) {
          sendJsonRpcError(res, 500, -32603, "Internal server error");
        }
      }
    });

    app.get(httpConfig.path, authController.requireAuthMiddleware, async (req, res) => {
      const sessionIdHeader = req.headers["mcp-session-id"];
      const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;
      if (!sessionId) {
        sendJsonRpcError(res, 400, -32000, "Invalid or missing mcp-session-id header");
        return;
      }
      const existing = sessions.get(sessionId);
      if (!existing) {
        sendJsonRpcError(res, 404, -32001, "Session not found");
        return;
      }
      if (!verifySessionPrincipal(existing, req, res, authController)) {
        return;
      }
      await existing.transport.handleRequest(req, res);
    });

    app.delete(httpConfig.path, authController.requireAuthMiddleware, async (req, res) => {
      const sessionIdHeader = req.headers["mcp-session-id"];
      const sessionId = Array.isArray(sessionIdHeader) ? sessionIdHeader[0] : sessionIdHeader;
      if (!sessionId) {
        sendJsonRpcError(res, 400, -32000, "Invalid or missing mcp-session-id header");
        return;
      }
      const existing = sessions.get(sessionId);
      if (!existing) {
        sendJsonRpcError(res, 404, -32001, "Session not found");
        return;
      }
      if (!verifySessionPrincipal(existing, req, res, authController)) {
        return;
      }
      await existing.transport.handleRequest(req, res);
    });
  }

  const httpServer = await new Promise<HttpServer>((resolve, reject) => {
    const srv = createHttpServer(app);
    const onError = (err: Error) => {
      srv.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      srv.off("error", onError);
      resolve(srv);
    };
    srv.once("error", onError);
    srv.once("listening", onListening);
    srv.listen(httpConfig.port, httpConfig.host);
  });

  const address = httpServer.address();
  actualPort = typeof address === "object" && address ? address.port : httpConfig.port;
  const url = `http://${hostForUrl}:${actualPort}${httpConfig.path}`;

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const [sid, session] of sessions) {
      session.unsubscribeTools();
      sessions.delete(sid);
      await session.transport.close().catch(() => {});
      await session.server.close().catch(() => {});
    }
    await new Promise<void>((resolve, reject) => {
      httpServer.close((err) => (err ? reject(err) : resolve()));
    }).catch(() => {});
  };

  return {
    url,
    port: actualPort,
    host: httpConfig.host,
    path: httpConfig.path,
    authMethods: authController.methods,
    close,
  };
}
