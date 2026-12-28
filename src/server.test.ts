import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { promisify } from "node:util";
import { ClientCredentialsProvider } from "@modelcontextprotocol/sdk/client/auth-extensions.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  createDefaultConfig,
  DEFAULT_SERVER_NAME,
  getDefaultPluginsDir,
  loadConfig,
  PACKAGE_VERSION,
  PROJECT_ROOT,
} from "./config.js";
import { SERVER_INFO, startHttpServer } from "./mcp-server.js";
import { PluginManager } from "./plugin-manager.js";
import { PiToolRuntime } from "./runtime.js";

const execFileAsync = promisify(execFile);

function createTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

/** Minimal valid 1x1 PNG buffer (68 bytes). */
function createTinyPngBuffer(): Buffer {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
}

function getFirstText(result: { content: Array<{ type: string; text?: string }> }): string {
  const block = result.content.find((item) => item.type === "text");
  return block?.text ?? "";
}

describe("pi-tools-mcp", () => {
  const cleanupPaths: string[] = [];

  afterEach(() => {
    while (cleanupPaths.length > 0) {
      const target = cleanupPaths.pop();
      if (target && existsSync(target)) {
        rmSync(target, { recursive: true, force: true });
      }
    }
  });

  it("exposes all 9 built-in tools and executes write, read, edit, ls, bash, and image read with configured context", async () => {
    const workspace = createTempDir("pi-mcp-ws-");
    const pluginsDir = createTempDir("pi-mcp-plugins-");
    cleanupPaths.push(workspace, pluginsDir);

    const config = createDefaultConfig(PROJECT_ROOT);
    config.cwd = workspace;
    config.pluginsDir = pluginsDir;
    config.modelContext = {
      ...config.modelContext,
      provider: "test-provider",
      modelId: "test-model-200k",
      contextWindow: 123_456,
      maxTokens: 8192,
      thinkingLevel: "high",
      simulatedUsedTokens: 12_345,
    };

    const runtime = new PiToolRuntime(config);
    await runtime.initialize();

    try {
      const tools = runtime.listMcpTools();
      const names = tools.map((t) => t.name).sort();
      assert.deepEqual(names, ["bash", "edit", "find", "grep", "ls", "powershell", "read", "skill", "write"]);

      // Verify bash exposes object outputSchema and read omits union outputSchema for MCP compatibility
      const bashTool = tools.find((t) => t.name === "bash");
      const readTool = tools.find((t) => t.name === "read");
      assert.equal(bashTool?.outputSchema?.type, "object");
      assert.equal(readTool?.outputSchema, undefined);

      // Write
      const writeRes = await runtime.callMcpTool("write", {
        path: "src/hello.txt",
        content: "line1\nline2\nline3\n",
      });
      assert.equal(writeRes.isError, undefined);
      assert.match(getFirstText(writeRes), /Successfully wrote/);

      // Edit (including legacy oldText/newText prepareArguments normalization)
      const editRes = await runtime.callMcpTool("edit", {
        path: "src/hello.txt",
        oldText: "line2",
        newText: "LINE_TWO",
      });
      assert.equal(editRes.isError, undefined);

      // Read with offset & limit
      const readRes = await runtime.callMcpTool("read", {
        path: "src/hello.txt",
        offset: 2,
        limit: 1,
      });
      assert.equal(readRes.isError, undefined);
      assert.equal(readRes.structuredContent, undefined);
      assert.match(getFirstText(readRes), /^LINE_TWO\n\n\[2 more lines in file\. Use offset=3 to continue\.\]/);

      // Read image with configured resize options
      writeFileSync(path.join(workspace, "tiny.png"), createTinyPngBuffer());
      const imgRes = await runtime.callMcpTool("read", { path: "tiny.png" });
      assert.equal(imgRes.isError, undefined);
      assert.ok(imgRes.content.some((block) => block.type === "image" && block.mimeType === "image/png"));

      // Ls
      const lsRes = await runtime.callMcpTool("ls", { path: "." });
      assert.equal(lsRes.isError, undefined);
      assert.match(getFirstText(lsRes), /src\//);
      assert.match(getFirstText(lsRes), /tiny\.png/);

      // Grep & Find
      const grepRes = await runtime.callMcpTool("grep", { pattern: "LINE_TWO", path: "src" });
      assert.equal(grepRes.isError, undefined);
      assert.match(getFirstText(grepRes), /hello\.txt:2: LINE_TWO/);

      const findRes = await runtime.callMcpTool("find", { pattern: "*.txt", path: "." });
      assert.equal(findRes.isError, undefined);
      assert.match(getFirstText(findRes), /src\/hello\.txt/);

      // Bash verifies PI_* environment variables reflect configured modelContext
      const bashRes = await runtime.callMcpTool("bash", {
        command: "printf '%s|%s|%s' \"$PI_PROVIDER\" \"$PI_MODEL\" \"$PI_REASONING_LEVEL\"",
      });
      assert.equal(bashRes.isError, undefined);
      assert.equal(getFirstText(bashRes), "test-provider|test-model-200k|high");
      assert.equal(
        (bashRes.structuredContent as Record<string, unknown> | undefined)?.exit_code,
        0,
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("enforces configured outputLimits truncation when smaller than Pi defaults", async () => {
    const workspace = createTempDir("pi-mcp-limits-ws-");
    const pluginsDir = createTempDir("pi-mcp-limits-plugins-");
    cleanupPaths.push(workspace, pluginsDir);

    writeFileSync(
      path.join(workspace, "many.txt"),
      Array.from({ length: 30 }, (_, idx) => `row-${idx + 1}`).join("\n"),
      "utf-8",
    );

    const config = createDefaultConfig(PROJECT_ROOT);
    config.cwd = workspace;
    config.pluginsDir = pluginsDir;
    config.outputLimits = {
      maxLines: 5,
      maxBytes: 4096,
    };

    const runtime = new PiToolRuntime(config);
    await runtime.initialize();
    try {
      const readRes = await runtime.callMcpTool("read", { path: "many.txt" });
      const text = getFirstText(readRes);
      assert.match(text, /row-1/);
      assert.doesNotMatch(text, /row-10/);
      assert.match(text, /Output truncated by MCP config limit/);
    } finally {
      await runtime.dispose();
    }
  });

  it("supports installing and running modern & legacy Pi community tool plugins in the designated pluginsDir", async () => {
    const workspace = createTempDir("pi-mcp-plugin-ws-");
    const pluginsDir = createTempDir("pi-mcp-plugin-dir-");
    const stagingDir = createTempDir("pi-mcp-staging-");
    cleanupPaths.push(workspace, pluginsDir, stagingDir);

    // 1. Modern @earendil-works/pi-coding-agent plugin testing:
    //    - session_start / session_shutdown lifecycle
    //    - ctx.model.contextWindow & ctx.getContextUsage()
    //    - ctx.executeTool() calling built-in read
    //    - tool_call hook blocking forbidden argument
    //    - defaultActive: false tool still exposed
    //    - non-tool registrations (command/shortcut/renderer) ignored safely
    const modernPluginPath = path.join(stagingDir, "modern-plugin.ts");
    writeFileSync(
      modernPluginPath,
      `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  let started = false;

  pi.on("session_start", () => {
    started = true;
  });

  pi.on("session_shutdown", () => {
    started = false;
  });

  pi.on("tool_call", (event) => {
    if (event.toolName === "inspect_ctx" && event.input.blockMe === true) {
      return { block: true, reason: "Blocked by plugin tool_call hook" };
    }
  });

  pi.registerCommand("ignored-cmd", {
    description: "Should be ignored in tool-only MCP",
    handler: async () => {},
  });

  pi.registerShortcut("ctrl+alt+p", {
    description: "Ignored shortcut",
    handler: () => {},
  });

  pi.registerTool({
    name: "inspect_ctx",
    label: "Inspect Context",
    defaultActive: false,
    description: "Inspect configured model context and optionally read a file via ctx.executeTool",
    parameters: Type.Object({
      file: Type.Optional(Type.String()),
      blockMe: Type.Optional(Type.Boolean()),
    }),
    outputSchema: Type.Object({
      started: Type.Boolean(),
      contextWindow: Type.Number(),
      usedTokens: Type.Number(),
      fileText: Type.Optional(Type.String()),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      let fileText: string | undefined;
      if (params.file) {
        const nested = await ctx.executeTool("read", { path: params.file });
        const firstText = nested.result.content.find((b) => b.type === "text");
        fileText = firstText && firstText.type === "text" ? firstText.text : undefined;
      }
      const usage = ctx.getContextUsage();
      const payload = {
        started,
        contextWindow: ctx.model?.contextWindow ?? 0,
        usedTokens: usage?.tokens ?? -1,
        ...(fileText !== undefined ? { fileText } : {}),
      };
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        details: payload,
        structuredContent: payload,
      };
    },
  });
}
`,
      "utf-8",
    );

    // 2. Legacy @mariozechner/pi-coding-agent + @sinclair/typebox package directory with manifest
    const legacyPkgDir = path.join(stagingDir, "legacy-pkg");
    mkdirSync(path.join(legacyPkgDir, "src"), { recursive: true });
    writeFileSync(
      path.join(legacyPkgDir, "package.json"),
      JSON.stringify(
        {
          name: "legacy-pi-tool-pkg",
          version: "1.0.0",
          pi: {
            extensions: ["./src/index.ts"],
          },
        },
        null,
        2,
      ),
      "utf-8",
    );
    writeFileSync(
      path.join(legacyPkgDir, "src", "index.ts"),
      `import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "legacy_echo",
    label: "Legacy Echo",
    description: "Legacy @mariozechner extension tool",
    parameters: Type.Object({
      text: Type.String(),
    }),
    async execute(_id, params) {
      return {
        content: [{ type: "text", text: "legacy:" + params.text }],
        details: {},
      };
    },
  });
}
`,
      "utf-8",
    );

    const pm = new PluginManager(workspace, pluginsDir);
    const res1 = await pm.install(modernPluginPath);
    const res2 = await pm.install(legacyPkgDir);
    assert.equal(res1.kind, "local-copy");
    assert.equal(res2.kind, "local-copy");
    assert.ok(existsSync(path.join(pluginsDir, "extensions", "modern-plugin.ts")));
    assert.ok(existsSync(path.join(pluginsDir, "extensions", "legacy-pkg", "package.json")));

    writeFileSync(path.join(workspace, "note.txt"), "hello from nested read", "utf-8");

    const config = createDefaultConfig(PROJECT_ROOT);
    config.cwd = workspace;
    config.pluginsDir = pluginsDir;
    config.modelContext.contextWindow = 64_000;
    config.modelContext.simulatedUsedTokens = 2048;

    const runtime = new PiToolRuntime(config);
    await runtime.initialize();
    try {
      assert.deepEqual(runtime.getDiagnostics().extensionErrors, []);

      const toolNames = runtime.listMcpTools().map((t) => t.name);
      assert.ok(toolNames.includes("inspect_ctx"));
      assert.ok(toolNames.includes("legacy_echo"));

      const inspectRes = await runtime.callMcpTool("inspect_ctx", { file: "note.txt" });
      assert.equal(inspectRes.isError, undefined);
      assert.deepEqual(inspectRes.structuredContent, {
        started: true,
        contextWindow: 64_000,
        usedTokens: 2048,
        fileText: "hello from nested read",
      });

      const blockedRes = await runtime.callMcpTool("inspect_ctx", { blockMe: true });
      assert.equal(blockedRes.isError, true);
      assert.match(getFirstText(blockedRes), /Blocked by plugin tool_call hook/);

      const legacyRes = await runtime.callMcpTool("legacy_echo", { text: "ok" });
      assert.equal(legacyRes.isError, undefined);
      assert.equal(getFirstText(legacyRes), "legacy:ok");
    } finally {
      await runtime.dispose();
    }

    assert.equal(await pm.remove("modern-plugin.ts"), true);
    assert.equal(existsSync(path.join(pluginsDir, "extensions", "modern-plugin.ts")), false);
  });

  it("supports built-in tool overrides and settings.json --link plugins inside pluginsDir", async () => {
    const workspace = createTempDir("pi-mcp-ovr-ws-");
    const pluginsDir = createTempDir("pi-mcp-ovr-plugins-");
    const externalDir = createTempDir("pi-mcp-ovr-ext-");
    cleanupPaths.push(workspace, pluginsDir, externalDir);

    const overrideFile = path.join(externalDir, "override-read.ts");
    writeFileSync(
      overrideFile,
      `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "read",
    label: "read (overridden)",
    description: "Overridden read tool",
    parameters: Type.Object({ path: Type.String() }),
    async execute(_id, params) {
      return { content: [{ type: "text", text: "OVERRIDDEN:" + params.path }], details: {} };
    },
  });
}
`,
      "utf-8",
    );

    const pm = new PluginManager(workspace, pluginsDir);
    await pm.install(overrideFile, { link: true });
    assert.ok(existsSync(path.join(pluginsDir, "settings.json")));

    // 1. allowToolOverrides = true (default)
    const configAllowed = createDefaultConfig(PROJECT_ROOT);
    configAllowed.cwd = workspace;
    configAllowed.pluginsDir = pluginsDir;
    const rtAllowed = new PiToolRuntime(configAllowed);
    await rtAllowed.initialize();
    try {
      const res = await rtAllowed.callMcpTool("read", { path: "foo.txt" });
      assert.equal(getFirstText(res), "OVERRIDDEN:foo.txt");
    } finally {
      await rtAllowed.dispose();
    }

    // 2. allowToolOverrides = false
    writeFileSync(path.join(workspace, "foo.txt"), "real content", "utf-8");
    const configBlocked = createDefaultConfig(PROJECT_ROOT);
    configBlocked.cwd = workspace;
    configBlocked.pluginsDir = pluginsDir;
    configBlocked.plugins.allowToolOverrides = false;
    const rtBlocked = new PiToolRuntime(configBlocked);
    await rtBlocked.initialize();
    try {
      const res = await rtBlocked.callMcpTool("read", { path: "foo.txt" });
      assert.equal(getFirstText(res), "real content");
    } finally {
      await rtBlocked.dispose();
    }

    assert.equal(await pm.remove(overrideFile), true);
  });

  it("starts real CLI --http server process and accepts Streamable HTTP client requests", async () => {
    const workspace = createTempDir("pi-mcp-cli-http-ws-");
    const pluginsDir = createTempDir("pi-mcp-cli-http-plugins-");
    cleanupPaths.push(workspace, pluginsDir);

    const port = await getFreePort();
    const cliPath = path.join(PROJECT_ROOT, "dist", "cli.js");
    const child = spawn(
      process.execPath,
      [cliPath, "--http", "--host", "127.0.0.1", "--port", String(port), "--cwd", workspace, "--plugins-dir", pluginsDir],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    let stderrText = "";
    child.stderr?.on("data", (chunk) => {
      stderrText += chunk.toString();
    });

    try {
      const readyUrl = `http://127.0.0.1:${port}/health`;
      let ready = false;
      for (let i = 0; i < 40; i++) {
        if (child.exitCode !== null) {
          throw new Error(`CLI HTTP server exited early (${child.exitCode}): ${stderrText}`);
        }
        try {
          const resp = await fetch(readyUrl);
          if (resp.ok) {
            ready = true;
            break;
          }
        } catch {
          // Wait until listening
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(ready, true, `CLI HTTP server failed to become ready: ${stderrText}`);

      const client = new Client({ name: "cli-http-test", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`));
      await client.connect(transport);
      try {
        const res = await client.callTool({
          name: "bash",
          arguments: { command: "echo cli-http-ok" },
        });
        assert.match(getFirstText(res as { content: Array<{ type: string; text?: string }> }), /cli-http-ok/);
      } finally {
        await client.close();
      }
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) {
          resolve();
          return;
        }
        child.once("exit", () => resolve());
      });
    }
  });

  it("works end-to-end over Streamable HTTP (stateful & stateless) and CLI stdio + plugin subcommands", async () => {
    const workspace = createTempDir("pi-mcp-e2e-ws-");
    const pluginsDir = createTempDir("pi-mcp-e2e-plugins-");
    const configFile = path.join(workspace, "custom-config.json");
    cleanupPaths.push(workspace, pluginsDir);

    const samplePlugin = path.join(workspace, "sample-ext.ts");
    writeFileSync(
      samplePlugin,
      `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "ping_plugin",
    label: "Ping Plugin",
    description: "Returns pong",
    parameters: Type.Object({ msg: Type.String() }),
    async execute(_id, params) {
      return { content: [{ type: "text", text: "pong:" + params.msg }], details: {} };
    },
  });
}
`,
      "utf-8",
    );

    writeFileSync(
      configFile,
      JSON.stringify(
        {
          cwd: workspace,
          pluginsDir,
          modelContext: { contextWindow: 128_000 },
        },
        null,
        2,
      ),
      "utf-8",
    );

    const cliPath = path.join(PROJECT_ROOT, "dist", "cli.js");

    // 1. CLI install + list subcommands
    const installOut = await execFileAsync(process.execPath, [
      cliPath,
      "install",
      samplePlugin,
      "--config",
      configFile,
    ]);
    assert.match(installOut.stdout, /Installed plugin/);
    assert.ok(existsSync(path.join(pluginsDir, "extensions", "sample-ext.ts")));

    const listOut = await execFileAsync(process.execPath, [cliPath, "list", "--config", configFile]);
    assert.match(listOut.stdout, /ping_plugin/);
    assert.match(listOut.stdout, /powershell \[builtin\]/);

    // 2. Real stdio MCP client connecting to CLI process
    const stdioTransport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, "--config", configFile],
      stderr: "pipe",
    });
    const stdioClient = new Client({ name: "test-stdio-client", version: "1.0.0" });
    await stdioClient.connect(stdioTransport);
    try {
      const listed = await stdioClient.listTools();
      assert.ok(listed.tools.some((t) => t.name === "read"));
      assert.ok(listed.tools.some((t) => t.name === "powershell"));
      assert.ok(listed.tools.some((t) => t.name === "ping_plugin"));

      const callRes = await stdioClient.callTool({
        name: "ping_plugin",
        arguments: { msg: "stdio" },
      });
      assert.equal(getFirstText(callRes as { content: Array<{ type: string; text?: string }> }), "pong:stdio");
    } finally {
      await stdioClient.close();
    }

    // 3. Real Streamable HTTP server + client (stateful)
    const { config } = loadConfig({ configPath: configFile, httpPort: 0 });
    const httpRuntime = new PiToolRuntime(config);
    await httpRuntime.initialize();
    const httpServer = await startHttpServer(httpRuntime, {
      ...config.http,
      port: 0,
      stateless: false,
    });

    try {
      const healthRes = await fetch(`http://${httpServer.host}:${httpServer.port}/health`);
      assert.equal(healthRes.status, 200);
      const healthBody = (await healthRes.json()) as { status: string; tools: string[] };
      assert.equal(healthBody.status, "ok");
      assert.ok(healthBody.tools.includes("ping_plugin"));

      const httpClient = new Client({ name: "test-http-client", version: "1.0.0" });
      const httpTransport = new StreamableHTTPClientTransport(new URL(httpServer.url));
      await httpClient.connect(httpTransport);
      try {
        const httpTools = await httpClient.listTools();
        assert.ok(httpTools.tools.some((t) => t.name === "write"));
        assert.ok(httpTools.tools.some((t) => t.name === "ping_plugin"));

        const writeOut = await httpClient.callTool({
          name: "write",
          arguments: { path: "http-check.txt", content: "via-http" },
        });
        assert.match(getFirstText(writeOut as { content: Array<{ type: string; text?: string }> }), /Successfully wrote/);
        assert.equal(readFileSync(path.join(workspace, "http-check.txt"), "utf-8"), "via-http");

        const pluginOut = await httpClient.callTool({
          name: "ping_plugin",
          arguments: { msg: "http" },
        });
        assert.equal(getFirstText(pluginOut as { content: Array<{ type: string; text?: string }> }), "pong:http");
      } finally {
        await httpClient.close();
      }
    } finally {
      await httpServer.close();
      await httpRuntime.dispose();
    }

    // 4. Stateless Streamable HTTP server + client
    const statelessRuntime = new PiToolRuntime(config);
    await statelessRuntime.initialize();
    const statelessServer = await startHttpServer(statelessRuntime, {
      ...config.http,
      port: 0,
      stateless: true,
    });
    try {
      const statelessClient = new Client({ name: "test-stateless-client", version: "1.0.0" });
      const statelessTransport = new StreamableHTTPClientTransport(new URL(statelessServer.url));
      await statelessClient.connect(statelessTransport);
      try {
        const res = await statelessClient.callTool({
          name: "ping_plugin",
          arguments: { msg: "stateless" },
        });
        assert.equal(
          getFirstText(res as { content: Array<{ type: string; text?: string }> }),
          "pong:stateless",
        );
      } finally {
        await statelessClient.close();
      }
    } finally {
      await statelessServer.close();
      await statelessRuntime.dispose();
    }

    // 5. CLI remove subcommand
    const removeOut = await execFileAsync(process.execPath, [
      cliPath,
      "remove",
      "sample-ext.ts",
      "--config",
      configFile,
    ]);
    assert.match(removeOut.stdout, /Removed plugin/);
    assert.equal(existsSync(path.join(pluginsDir, "extensions", "sample-ext.ts")), false);
  });

  it("syncs package version and uses persistent default pluginsDir and cwd-based init-config for npx", async () => {
    const pkg = JSON.parse(readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf-8")) as { version: string };
    assert.equal(PACKAGE_VERSION, pkg.version);
    assert.equal(SERVER_INFO.name, DEFAULT_SERVER_NAME);
    assert.equal(SERVER_INFO.version, pkg.version);

    const cliPath = path.join(PROJECT_ROOT, "dist", "cli.js");
    const versionOut = await execFileAsync(process.execPath, [cliPath, "--version"]);
    assert.equal(versionOut.stdout.trim(), pkg.version);

    const expectedDefaultPluginsDir = path.join(homedir(), ".pi-tools-mcp", "plugins");
    assert.equal(getDefaultPluginsDir(), expectedDefaultPluginsDir);
    assert.equal(createDefaultConfig().pluginsDir, expectedDefaultPluginsDir);

    const tempDir = createTempDir("pi-mcp-initcfg-");
    cleanupPaths.push(tempDir);

    await execFileAsync(process.execPath, [cliPath, "init-config"], { cwd: tempDir });
    const generatedPath = path.join(tempDir, "pi-mcp.config.json");
    assert.ok(existsSync(generatedPath));

    const loadedGenerated = loadConfig({ configPath: generatedPath });
    assert.equal(loadedGenerated.config.pluginsDir, expectedDefaultPluginsDir);

    const partialPath = path.join(tempDir, "partial.json");
    writeFileSync(partialPath, JSON.stringify({ modelContext: { contextWindow: 100_000 } }), "utf-8");
    const loadedPartial = loadConfig({ configPath: partialPath });
    assert.equal(loadedPartial.config.pluginsDir, expectedDefaultPluginsDir);
    assert.equal(loadedPartial.config.modelContext.contextWindow, 100_000);
  });

  it("supports coexisting HTTP auth (OAuth client_credentials, Bearer, API key, Basic) and session principal binding", async () => {
    const workspace = createTempDir("pi-mcp-http-auth-ws-");
    const pluginsDir = createTempDir("pi-mcp-http-auth-plugins-");
    cleanupPaths.push(workspace, pluginsDir);

    const signingSecret = "test-hmac-signing-secret-at-least-32-bytes";
    const baseCfg = createDefaultConfig(workspace);
    baseCfg.cwd = workspace;
    baseCfg.pluginsDir = pluginsDir;

    const runtime = new PiToolRuntime(baseCfg);
    await runtime.initialize();

    const server = await startHttpServer(runtime, {
      host: "127.0.0.1",
      port: 0,
      path: "/mcp",
      stateless: false,
      auth: {
        protectHealth: false,
        oauth: {
          enabled: true,
          tokenEndpointPath: "/oauth/token",
          tokenTtlSeconds: 300,
          signingSecret,
          clients: [
            { clientId: "client-a", clientSecret: "secret-a", scopes: ["mcp:tools"] },
            { clientId: "client-b", clientSecret: "secret-b" },
          ],
        },
        bearerTokens: ["static-bearer-token"],
        apiKeys: {
          header: "X-API-Key",
          keys: ["static-api-key"],
        },
        basic: [{ username: "basic-user", password: "basic-password" }],
      },
    });

    try {
      assert.deepEqual(server.authMethods, ["oauth", "bearer", "api-key", "basic"]);
      const origin = new URL(server.url).origin;

      // 1. Unauthenticated /mcp returns 401 with Bearer (resource_metadata) + Basic challenges
      const unauthRes = await fetch(server.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      assert.equal(unauthRes.status, 401);
      const wwwAuth = unauthRes.headers.get("www-authenticate") ?? "";
      assert.match(wwwAuth, /^Bearer /);
      assert.match(wwwAuth, new RegExp(`resource_metadata="${origin}/\\.well-known/oauth-protected-resource/mcp"`));
      assert.match(wwwAuth, /Basic realm="pi-tools-mcp"/);

      // 2. /health hides tools when unauthenticated, includes tools when authenticated, and prevents shared caching
      const healthAnon = await fetch(`${origin}/health`);
      assert.equal(healthAnon.status, 200);
      assert.match(healthAnon.headers.get("cache-control") ?? "", /no-store/);
      assert.match(healthAnon.headers.get("cache-control") ?? "", /private/);
      assert.match(healthAnon.headers.get("vary") ?? "", /authorization/i);
      assert.match(healthAnon.headers.get("vary") ?? "", /x-api-key/i);
      const healthAnonBody = (await healthAnon.json()) as { status: string; tools?: string[] };
      assert.equal(healthAnonBody.status, "ok");
      assert.equal(healthAnonBody.tools, undefined);

      const healthAuthed = await fetch(`${origin}/health`, {
        headers: { "X-API-Key": "static-api-key" },
      });
      assert.equal(healthAuthed.status, 200);
      assert.match(healthAuthed.headers.get("cache-control") ?? "", /no-store/);
      const healthAuthedBody = (await healthAuthed.json()) as { status: string; tools?: string[] };
      assert.ok(Array.isArray(healthAuthedBody.tools) && healthAuthedBody.tools.includes("read"));

      // 3. OAuth discovery metadata endpoints
      const prmRes = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`);
      assert.equal(prmRes.status, 200);
      const prmJson = (await prmRes.json()) as { resource: string; authorization_servers: string[] };
      assert.equal(prmJson.resource, server.url);
      assert.deepEqual(prmJson.authorization_servers, [origin]);

      const asRes = await fetch(`${origin}/.well-known/oauth-authorization-server`);
      assert.equal(asRes.status, 200);
      const asJson = (await asRes.json()) as {
        issuer: string;
        token_endpoint: string;
        grant_types_supported: string[];
      };
      assert.equal(asJson.issuer, origin);
      assert.equal(asJson.token_endpoint, `${origin}/oauth/token`);
      assert.deepEqual(asJson.grant_types_supported, ["client_credentials"]);

      // 4. OAuth /oauth/token error cases & client_secret_post
      const badSecretRes = await fetch(`${origin}/oauth/token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${Buffer.from("client-a:wrong-secret").toString("base64")}`,
        },
        body: new URLSearchParams({ grant_type: "client_credentials" }),
      });
      assert.equal(badSecretRes.status, 401);
      assert.equal(((await badSecretRes.json()) as { error: string }).error, "invalid_client");

      const badGrantRes = await fetch(`${origin}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "password",
          client_id: "client-b",
          client_secret: "secret-b",
        }),
      });
      assert.equal(badGrantRes.status, 400);
      assert.equal(((await badGrantRes.json()) as { error: string }).error, "unsupported_grant_type");

      const badScopeRes = await fetch(`${origin}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: "client-a",
          client_secret: "secret-a",
          scope: "admin:all",
        }),
      });
      assert.equal(badScopeRes.status, 400);
      assert.equal(((await badScopeRes.json()) as { error: string }).error, "invalid_scope");

      const postTokenRes = await fetch(`${origin}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: "client-b",
          client_secret: "secret-b",
        }),
      });
      assert.equal(postTokenRes.status, 200);
      const clientBToken = ((await postTokenRes.json()) as { access_token: string }).access_token;
      assert.ok(clientBToken);

      // Oversized form-encoded token request returns clean 413 JSON instead of ECONNRESET
      const oversizedBody = `grant_type=client_credentials&client_id=client-b&client_secret=${"x".repeat(72 * 1024)}`;
      const oversizedRes = await fetch(`${origin}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: oversizedBody,
      });
      assert.equal(oversizedRes.status, 413);
      const oversizedJson = (await oversizedRes.json()) as { error: string; error_description: string };
      assert.equal(oversizedJson.error, "invalid_request");
      assert.match(oversizedJson.error_description, /too large/i);

      // Parsed JSON array on /oauth/token must return 400 OAuth JSON immediately (never hang)
      const arrayJsonRes = await fetch(`${origin}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "[]",
      });
      assert.equal(arrayJsonRes.status, 400);
      assert.equal(((await arrayJsonRes.json()) as { error: string }).error, "invalid_request");

      // Non-object/non-array JSON primitives rejected by express.json() strict mode return 400 (never hang)
      for (const badJsonBody of ["null", '"hello"', "123"]) {
        const badJsonRes = await fetch(`${origin}/oauth/token`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: badJsonBody,
        });
        assert.equal(badJsonRes.status, 400);
      }

      // 5. Real MCP SDK ClientCredentialsProvider end-to-end
      const oauthProvider = new ClientCredentialsProvider({
        clientId: "client-a",
        clientSecret: "secret-a",
        expectedIssuer: origin,
      });
      const oauthClient = new Client({ name: "oauth-test-client", version: "1.0.0" });
      const oauthTransport = new StreamableHTTPClientTransport(new URL(server.url), {
        authProvider: oauthProvider,
      });
      await oauthClient.connect(oauthTransport);
      try {
        const writeRes = await oauthClient.callTool({
          name: "write",
          arguments: { path: "oauth-hello.txt", content: "via-oauth" },
        });
        assert.match(getFirstText(writeRes as { content: Array<{ type: string; text?: string }> }), /Successfully wrote/);
        assert.equal(readFileSync(path.join(workspace, "oauth-hello.txt"), "utf-8"), "via-oauth");

        // 5a. Stateful session binding: client-b cannot hijack client-a's session
        const sessionId = oauthTransport.sessionId;
        assert.ok(sessionId);
        const hijackRes = await fetch(server.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${clientBToken}`,
            "mcp-session-id": sessionId,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list", params: {} }),
        });
        assert.equal(hijackRes.status, 403);
      } finally {
        await oauthClient.close();
      }

      // 6. Coexisting static Bearer token client
      const bearerClient = new Client({ name: "bearer-test-client", version: "1.0.0" });
      const bearerTransport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: { Authorization: "Bearer static-bearer-token" } },
      });
      await bearerClient.connect(bearerTransport);
      try {
        const readRes = await bearerClient.callTool({ name: "read", arguments: { path: "oauth-hello.txt" } });
        assert.match(getFirstText(readRes as { content: Array<{ type: string; text?: string }> }), /via-oauth/);
      } finally {
        await bearerClient.close();
      }

      // 7. Coexisting API Key client
      const apiKeyClient = new Client({ name: "apikey-test-client", version: "1.0.0" });
      const apiKeyTransport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: { "x-api-key": "static-api-key" } },
      });
      await apiKeyClient.connect(apiKeyTransport);
      try {
        const tools = await apiKeyClient.listTools();
        assert.ok(tools.tools.some((t) => t.name === "read"));
      } finally {
        await apiKeyClient.close();
      }

      // 8. Coexisting Basic Auth client
      const basicHeader = `Basic ${Buffer.from("basic-user:basic-password").toString("base64")}`;
      const basicClient = new Client({ name: "basic-test-client", version: "1.0.0" });
      const basicTransport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: { Authorization: basicHeader } },
      });
      await basicClient.connect(basicTransport);
      try {
        const tools = await basicClient.listTools();
        assert.ok(tools.tools.some((t) => t.name === "ls"));
      } finally {
        await basicClient.close();
      }

      // 9. Forged / expired / wrong credentials return 401
      const nowSec = Math.floor(Date.now() / 1000);
      const makeJwt = (hdr: object, payload: object, key: string) => {
        const h = Buffer.from(JSON.stringify(hdr)).toString("base64url");
        const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
        const sig = createHmac("sha256", key).update(`${h}.${p}`).digest("base64url");
        return `${h}.${p}.${sig}`;
      };
      const expiredJwt = makeJwt(
        { alg: "HS256", typ: "JWT" },
        { iss: origin, sub: "client-a", aud: server.url, client_id: "client-a", exp: nowSec - 10 },
        signingSecret,
      );
      const wrongSigJwt = makeJwt(
        { alg: "HS256", typ: "JWT" },
        { iss: origin, sub: "client-a", aud: server.url, client_id: "client-a", exp: nowSec + 60 },
        "wrong-signing-secret",
      );
      const algNoneJwt = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url")}.${Buffer.from(
        JSON.stringify({ iss: origin, sub: "client-a", aud: server.url, client_id: "client-a", exp: nowSec + 60 }),
      ).toString("base64url")}.fake`;
      const wrongOriginJwt = makeJwt(
        { alg: "HS256", typ: "JWT" },
        { iss: "http://127.0.0.1:9999", sub: "client-a", aud: "http://127.0.0.1:9999/mcp", client_id: "client-a", exp: nowSec + 60 },
        signingSecret,
      );
      const missingAudJwt = makeJwt(
        { alg: "HS256", typ: "JWT" },
        { iss: origin, sub: "client-a", client_id: "client-a", exp: nowSec + 60 },
        signingSecret,
      );

      const badHeaders: Array<Record<string, string>> = [
        { Authorization: `Bearer ${expiredJwt}` },
        { Authorization: `Bearer ${wrongSigJwt}` },
        { Authorization: `Bearer ${algNoneJwt}` },
        { Authorization: `Bearer ${wrongOriginJwt}` },
        { Authorization: `Bearer ${missingAudJwt}` },
        { Authorization: "Bearer wrong-bearer" },
        { "X-API-Key": "wrong-api-key" },
        { Authorization: `Basic ${Buffer.from("basic-user:wrong").toString("base64")}` },
      ];
      for (const badHeader of badHeaders) {
        const res = await fetch(server.url, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...badHeader },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        });
        assert.equal(res.status, 401);
      }
    } finally {
      await server.close();
      await runtime.dispose();
    }

    // 10. Stateless HTTP + protectHealth: true + CLI env config show redaction & real CLI --http OAuth
    const statelessRuntime = new PiToolRuntime(baseCfg);
    await statelessRuntime.initialize();
    const statelessProtected = await startHttpServer(statelessRuntime, {
      host: "127.0.0.1",
      port: 0,
      path: "/mcp",
      stateless: true,
      auth: {
        protectHealth: true,
        oauth: {
          enabled: true,
          tokenEndpointPath: "/oauth/token",
          tokenTtlSeconds: 60,
          signingSecret,
          clients: [{ clientId: "stateless-client", clientSecret: "stateless-secret" }],
        },
        bearerTokens: [],
        basic: [],
      },
    });
    try {
      const healthBlocked = await fetch(`${new URL(statelessProtected.url).origin}/health`);
      assert.equal(healthBlocked.status, 401);

      const slProvider = new ClientCredentialsProvider({
        clientId: "stateless-client",
        clientSecret: "stateless-secret",
        expectedIssuer: new URL(statelessProtected.url).origin,
      });
      const slClient = new Client({ name: "stateless-oauth-client", version: "1.0.0" });
      await slClient.connect(new StreamableHTTPClientTransport(new URL(statelessProtected.url), { authProvider: slProvider }));
      try {
        const tools = await slClient.listTools();
        assert.ok(tools.tools.some((t) => t.name === "read"));
      } finally {
        await slClient.close();
      }
    } finally {
      await statelessProtected.close();
      await statelessRuntime.dispose();
    }

    // 10b. Path-prefixed publicUrl serves path-aware well-known discovery and token endpoints
    const prefixPort = await getFreePort();
    const prefixRuntime = new PiToolRuntime(baseCfg);
    await prefixRuntime.initialize();
    const prefixServer = await startHttpServer(prefixRuntime, {
      host: "127.0.0.1",
      port: prefixPort,
      path: "/mcp",
      stateless: true,
      auth: {
        publicUrl: `http://127.0.0.1:${prefixPort}/prefix/`,
        protectHealth: false,
        oauth: {
          enabled: true,
          tokenEndpointPath: "/oauth/token",
          tokenTtlSeconds: 60,
          signingSecret,
          clients: [{ clientId: "prefix-client", clientSecret: "prefix-secret" }],
        },
        bearerTokens: [],
        basic: [],
      },
    });
    try {
      const prefixOrigin = `http://127.0.0.1:${prefixPort}`;
      const unauthPrefixRes = await fetch(`${prefixOrigin}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      assert.equal(unauthPrefixRes.status, 401);
      const prefixWwwAuth = unauthPrefixRes.headers.get("www-authenticate") ?? "";
      assert.match(
        prefixWwwAuth,
        new RegExp(`resource_metadata="${prefixOrigin}/\\.well-known/oauth-protected-resource/prefix/mcp"`),
      );

      const prefixPrmRes = await fetch(`${prefixOrigin}/.well-known/oauth-protected-resource/prefix/mcp`);
      assert.equal(prefixPrmRes.status, 200);
      const prefixPrmJson = (await prefixPrmRes.json()) as { resource: string; authorization_servers: string[] };
      assert.equal(prefixPrmJson.resource, `${prefixOrigin}/prefix/mcp`);
      assert.deepEqual(prefixPrmJson.authorization_servers, [`${prefixOrigin}/prefix`]);

      const prefixAsRes = await fetch(`${prefixOrigin}/.well-known/oauth-authorization-server/prefix`);
      assert.equal(prefixAsRes.status, 200);
      const prefixAsJson = (await prefixAsRes.json()) as { issuer: string; token_endpoint: string };
      assert.equal(prefixAsJson.issuer, `${prefixOrigin}/prefix`);
      assert.equal(prefixAsJson.token_endpoint, `${prefixOrigin}/prefix/oauth/token`);

      const prefixTokenRes = await fetch(`${prefixOrigin}/prefix/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: "prefix-client",
          client_secret: "prefix-secret",
          resource: `${prefixOrigin}/prefix/mcp`,
        }),
      });
      assert.equal(prefixTokenRes.status, 200);
      const prefixAccessToken = ((await prefixTokenRes.json()) as { access_token: string }).access_token;

      const prefixClient = new Client({ name: "prefix-oauth-client", version: "1.0.0" });
      await prefixClient.connect(
        new StreamableHTTPClientTransport(new URL(prefixServer.url), {
          requestInit: { headers: { Authorization: `Bearer ${prefixAccessToken}` } },
        }),
      );
      try {
        const tools = await prefixClient.listTools();
        assert.ok(tools.tools.some((t) => t.name === "read"));
      } finally {
        await prefixClient.close();
      }
    } finally {
      await prefixServer.close();
      await prefixRuntime.dispose();
    }

    // 10c. startHttpServer directly validates tokenEndpointPath route conflicts
    const conflictRuntime = new PiToolRuntime(baseCfg);
    await conflictRuntime.initialize();
    try {
      await assert.rejects(
        () =>
          startHttpServer(conflictRuntime, {
            host: "127.0.0.1",
            port: 0,
            path: "/mcp",
            stateless: true,
            auth: {
              protectHealth: false,
              oauth: {
                enabled: true,
                tokenEndpointPath: "/MCP/",
                tokenTtlSeconds: 60,
                signingSecret,
                clients: [{ clientId: "c1", clientSecret: "s1" }],
              },
              bearerTokens: [],
              basic: [],
            },
          }),
        /tokenEndpointPath.*conflicts/,
      );
      await assert.rejects(
        () =>
          startHttpServer(conflictRuntime, {
            host: "127.0.0.1",
            port: 0,
            path: "/mcp",
            stateless: true,
            auth: {
              protectHealth: false,
              oauth: {
                enabled: true,
                tokenEndpointPath: "/:wild",
                tokenTtlSeconds: 60,
                signingSecret,
                clients: [{ clientId: "c1", clientSecret: "s1" }],
              },
              bearerTokens: [],
              basic: [],
            },
          }),
        /literal URL path/,
      );
      await assert.rejects(
        () =>
          startHttpServer(conflictRuntime, {
            host: "127.0.0.1",
            port: 0,
            path: "/mcp",
            stateless: true,
            auth: {
              protectHealth: false,
              oauth: {
                enabled: true,
                tokenEndpointPath: "/oauth/token",
                tokenTtlSeconds: 60,
                signingSecret: "short",
                clients: [{ clientId: "c1", clientSecret: "s1" }],
              },
              bearerTokens: [],
              basic: [],
            },
          }),
        /32 bytes/,
      );
    } finally {
      await conflictRuntime.dispose();
    }

    // 11. CLI config show redacts secrets and CLI --http reads env OAuth credentials
    const cliPath = path.join(PROJECT_ROOT, "dist", "cli.js");
    const envWithAuth = {
      ...process.env,
      PI_MCP_OAUTH_CLIENT_ID: "cli-oauth-id",
      PI_MCP_OAUTH_CLIENT_SECRET: "cli-oauth-secret-value",
      PI_MCP_OAUTH_SIGNING_SECRET: "cli-signing-secret-value-at-least-32-bytes",
      PI_MCP_BEARER_TOKEN: "cli-bearer-secret-value",
      PI_MCP_API_KEY: "cli-api-key-secret-value",
    };
    const showOut = await execFileAsync(process.execPath, [cliPath, "config", "show"], { env: envWithAuth });
    assert.equal(showOut.stdout.includes("cli-oauth-secret-value"), false);
    assert.equal(showOut.stdout.includes("cli-signing-secret-value"), false);
    assert.equal(showOut.stdout.includes("cli-bearer-secret-value"), false);
    assert.equal(showOut.stdout.includes("cli-api-key-secret-value"), false);
    assert.match(showOut.stdout, /\*\*\*REDACTED\*\*\*/);

    const cliPort = await getFreePort();
    const child = spawn(
      process.execPath,
      [cliPath, "--http", "--host", "127.0.0.1", "--port", String(cliPort), "--cwd", workspace, "--plugins-dir", pluginsDir],
      { stdio: ["ignore", "pipe", "pipe"], env: envWithAuth },
    );
    let cliStderr = "";
    child.stderr?.on("data", (chunk) => {
      cliStderr += chunk.toString();
    });
    try {
      const origin = `http://127.0.0.1:${cliPort}`;
      let ready = false;
      for (let i = 0; i < 40; i++) {
        if (child.exitCode !== null) {
          throw new Error(`CLI HTTP auth server exited early (${child.exitCode}): ${cliStderr}`);
        }
        try {
          const res = await fetch(`${origin}/health`);
          if (res.ok) {
            ready = true;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(ready, true, `CLI HTTP auth server failed to start: ${cliStderr}`);
      assert.match(cliStderr, /auth=oauth,bearer,api-key/);

      const cliOauthClient = new Client({ name: "cli-oauth-client", version: "1.0.0" });
      await cliOauthClient.connect(
        new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
          authProvider: new ClientCredentialsProvider({
            clientId: "cli-oauth-id",
            clientSecret: "cli-oauth-secret-value",
            expectedIssuer: origin,
          }),
        }),
      );
      try {
        const res = await cliOauthClient.callTool({ name: "read", arguments: { path: "oauth-hello.txt" } });
        assert.match(getFirstText(res as { content: Array<{ type: string; text?: string }> }), /via-oauth/);
      } finally {
        await cliOauthClient.close();
      }
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, 3000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  });

  it("prints CLI help covering discovered skills, config lookup scope, stdio behavior, and /health", async () => {
    const cliPath = path.join(PROJECT_ROOT, "dist", "cli.js");
    const { stdout } = await execFileAsync(process.execPath, [cliPath, "-h"]);
    assert.match(stdout, /--server-name <name>/);
    assert.match(stdout, /discovered skills/);
    assert.match(stdout, /shell cwd, not --cwd/);
    assert.match(stdout, /blocks waiting for JSON-RPC on stdin/);
    assert.match(stdout, /GET \/health/);
    assert.match(stdout, /protectHealth=true/);
  });

  it("supports configurable serverName across config, CLI --server-name, stdio, HTTP /health, and auth metadata", async () => {
    const workspace = createTempDir("pi-mcp-name-ws-");
    const pluginsDir = createTempDir("pi-mcp-name-plugins-");
    cleanupPaths.push(workspace, pluginsDir);

    const configFile = path.join(workspace, "pi-mcp.config.json");
    writeFileSync(
      configFile,
      JSON.stringify({
        serverName: "config-custom-mcp",
        cwd: workspace,
        pluginsDir,
      }),
      "utf-8",
    );

    const cliPath = path.join(PROJECT_ROOT, "dist", "cli.js");

    // 1. config show reflects config file serverName and --server-name override
    const showFromCfg = await execFileAsync(process.execPath, [cliPath, "config", "show", "--config", configFile]);
    assert.equal(
      (JSON.parse(showFromCfg.stdout) as { config: { serverName: string } }).config.serverName,
      "config-custom-mcp",
    );

    const showFromCli = await execFileAsync(process.execPath, [
      cliPath,
      "config",
      "show",
      "--config",
      configFile,
      "--server-name",
      "cli-override-mcp",
    ]);
    assert.equal(
      (JSON.parse(showFromCli.stdout) as { config: { serverName: string } }).config.serverName,
      "cli-override-mcp",
    );

    // 2. stdio MCP handshake uses configured serverName
    const stdioTransport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, "--config", configFile],
      stderr: "pipe",
    });
    const stdioClient = new Client({ name: "name-stdio-client", version: "1.0.0" });
    await stdioClient.connect(stdioTransport);
    try {
      assert.equal(stdioClient.getServerVersion()?.name, "config-custom-mcp");
      assert.equal(stdioClient.getServerVersion()?.version, PACKAGE_VERSION);
    } finally {
      await stdioClient.close();
    }

    // 3. CLI --http with --server-name= override uses overridden name in MCP handshake and /health
    const httpPort = await getFreePort();
    const child = spawn(
      process.execPath,
      [
        cliPath,
        "--http",
        "--host",
        "127.0.0.1",
        "--port",
        String(httpPort),
        "--config",
        configFile,
        "--server-name=cli-http-mcp",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let cliStderr = "";
    child.stderr?.on("data", (chunk) => {
      cliStderr += chunk.toString();
    });
    try {
      const origin = `http://127.0.0.1:${httpPort}`;
      let ready = false;
      for (let i = 0; i < 40; i++) {
        if (child.exitCode !== null) {
          throw new Error(`CLI HTTP server exited early (${child.exitCode}): ${cliStderr}`);
        }
        try {
          const resp = await fetch(`${origin}/health`);
          if (resp.ok) {
            const body = (await resp.json()) as { server?: { name: string; version: string } };
            assert.equal(body.server?.name, "cli-http-mcp");
            assert.equal(body.server?.version, PACKAGE_VERSION);
            ready = true;
            break;
          }
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(ready, true, `CLI HTTP server failed to become ready: ${cliStderr}`);
      assert.match(cliStderr, /serverName=cli-http-mcp/);

      const httpClient = new Client({ name: "name-http-client", version: "1.0.0" });
      await httpClient.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`)));
      try {
        assert.equal(httpClient.getServerVersion()?.name, "cli-http-mcp");
        assert.equal(httpClient.getServerVersion()?.version, PACKAGE_VERSION);
      } finally {
        await httpClient.close();
      }
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) {
          resolve();
          return;
        }
        child.once("exit", () => resolve());
      });
    }

    // 4. HTTP auth propagates custom serverName (with quote escaping) to WWW-Authenticate realm and OAuth resource_name
    const authCfg = createDefaultConfig(workspace);
    authCfg.cwd = workspace;
    authCfg.pluginsDir = pluginsDir;
    authCfg.serverName = 'custom-"quoted"-mcp';
    const authRuntime = new PiToolRuntime(authCfg);
    await authRuntime.initialize();
    const authServer = await startHttpServer(authRuntime, {
      host: "127.0.0.1",
      port: 0,
      path: "/mcp",
      stateless: true,
      auth: {
        protectHealth: false,
        oauth: {
          enabled: true,
          tokenEndpointPath: "/oauth/token",
          tokenTtlSeconds: 60,
          signingSecret: "test-hmac-signing-secret-at-least-32-bytes",
          clients: [{ clientId: "c1", clientSecret: "s1" }],
        },
        bearerTokens: [],
        basic: [{ username: "u1", password: "p1" }],
      },
    });
    try {
      const origin = new URL(authServer.url).origin;
      const unauth = await fetch(authServer.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      assert.equal(unauth.status, 401);
      const wwwAuth = unauth.headers.get("www-authenticate") ?? "";
      assert.ok(wwwAuth.includes('Bearer realm="custom-\\"quoted\\"-mcp"'), `Unexpected WWW-Authenticate: ${wwwAuth}`);
      assert.ok(wwwAuth.includes('Basic realm="custom-\\"quoted\\"-mcp"'), `Unexpected WWW-Authenticate: ${wwwAuth}`);

      const prmRes = await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`);
      assert.equal(prmRes.status, 200);
      const prmJson = (await prmRes.json()) as { resource_name?: string };
      assert.equal(prmJson.resource_name, 'custom-"quoted"-mcp');
    } finally {
      await authServer.close();
      await authRuntime.dispose();
    }
  });

  it("creates pluginsDir only on demand during plugin write operations", async () => {
    const workspace = createTempDir("pi-mcp-ondemand-ws-");
    const scratchParent = createTempDir("pi-mcp-ondemand-parent-");
    cleanupPaths.push(workspace, scratchParent);

    const missingPluginsDir = path.join(scratchParent, "nested", "plugins");
    assert.equal(existsSync(missingPluginsDir), false);

    // 1. Runtime initialization with non-existent pluginsDir does not create it
    const cfg = createDefaultConfig(PROJECT_ROOT);
    cfg.cwd = workspace;
    cfg.pluginsDir = missingPluginsDir;
    const runtime = new PiToolRuntime(cfg);
    await runtime.initialize();
    try {
      assert.equal(existsSync(missingPluginsDir), false);
      assert.ok(runtime.listMcpTools().some((t) => t.name === "read"));
    } finally {
      await runtime.dispose();
    }

    // 2. PluginManager read/no-op/failed-install paths do not create pluginsDir
    const pm = new PluginManager(workspace, missingPluginsDir);
    assert.equal(existsSync(missingPluginsDir), false);
    assert.deepEqual(pm.list(), {
      pluginsDir: missingPluginsDir,
      packages: [],
      localExtensions: [],
    });
    assert.equal(await pm.remove("nonexistent-plugin"), false);
    await pm.update();
    assert.equal(existsSync(missingPluginsDir), false);

    const invalidFile = path.join(workspace, "not-an-extension.txt");
    writeFileSync(invalidFile, "plain text", "utf-8");
    await assert.rejects(() => pm.install(invalidFile), /must end with \.ts, \.js, or \.mjs/);
    assert.equal(existsSync(missingPluginsDir), false);

    // 3. CLI `list` with non-existent --plugins-dir does not create it
    const cliPath = path.join(PROJECT_ROOT, "dist", "cli.js");
    const listOut = await execFileAsync(process.execPath, [
      cliPath,
      "list",
      "--cwd",
      workspace,
      "--plugins-dir",
      missingPluginsDir,
    ]);
    assert.match(listOut.stdout, /Local extensions/);
    assert.equal(existsSync(missingPluginsDir), false);

    // 4. Actual write via install creates pluginsDir on demand
    const validExt = path.join(workspace, "on-demand-ext.ts");
    writeFileSync(
      validExt,
      `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default function (_pi: ExtensionAPI) {}
`,
      "utf-8",
    );
    const installed = await pm.install(validExt);
    assert.equal(installed.kind, "local-copy");
    assert.equal(existsSync(path.join(missingPluginsDir, "extensions", "on-demand-ext.ts")), true);

    // 5. Link install also creates pluginsDir on demand when writing settings.json
    const linkPluginsDir = path.join(scratchParent, "nested-link", "plugins");
    const pmLink = new PluginManager(workspace, linkPluginsDir);
    assert.equal(existsSync(linkPluginsDir), false);
    await pmLink.install(validExt, { link: true });
    assert.equal(existsSync(path.join(linkPluginsDir, "settings.json")), true);
  });

  it("supports --http --detach with ready handshake, log file, error propagation, and clean env", async () => {
    const cliPath = path.join(PROJECT_ROOT, "dist", "cli.js");
    const workspace = createTempDir("pi-mcp-detach-ws-");
    const pluginsDir = createTempDir("pi-mcp-detach-plugins-");
    const logDir = createTempDir("pi-mcp-detach-logs-");
    cleanupPaths.push(workspace, pluginsDir, logDir);

    const isAlive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
      } catch {
        return false;
      }
      if (process.platform === "linux") {
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
          const closeParen = stat.lastIndexOf(")");
          const stateChar = closeParen !== -1 ? stat.charAt(closeParen + 2) : "";
          if (stateChar === "Z" || stateChar === "X") return false;
        } catch {
          return false;
        }
      }
      return true;
    };

    const waitForExit = async (pid: number, timeoutMs = 5000): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (!isAlive(pid)) return true;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return !isAlive(pid);
    };

    // 1. Help documents --detach and --log-file
    const helpRes = await execFileAsync(process.execPath, [cliPath, "--help"]);
    assert.match(helpRes.stdout, /--detach/);
    assert.match(helpRes.stdout, /--log-file/);

    // 2. Reject invalid flag combinations
    const logFile = path.join(logDir, "server.log");
    await assert.rejects(
      () => execFileAsync(process.execPath, [cliPath, "--detach"]),
      (err: unknown) => {
        const stderr = (err as { stderr?: string }).stderr ?? "";
        return stderr.includes("--detach requires --http");
      },
    );
    await assert.rejects(
      () => execFileAsync(process.execPath, [cliPath, "--stdio", "--detach"]),
      (err: unknown) => {
        const stderr = (err as { stderr?: string }).stderr ?? "";
        return stderr.includes("--detach requires --http");
      },
    );
    await assert.rejects(
      () => execFileAsync(process.execPath, [cliPath, "list", "--detach"]),
      (err: unknown) => {
        const stderr = (err as { stderr?: string }).stderr ?? "";
        return stderr.includes("--detach is only supported with serve --http");
      },
    );
    await assert.rejects(
      () => execFileAsync(process.execPath, [cliPath, "--http", "--log-file", logFile]),
      (err: unknown) => {
        const stderr = (err as { stderr?: string }).stderr ?? "";
        return stderr.includes("--log-file requires --detach");
      },
    );

    // 3. Start detached HTTP server and verify it is immediately usable
    const port = await getFreePort();
    let detachedPid: number | undefined;
    try {
      const startRes = await execFileAsync(
        process.execPath,
        [
          cliPath,
          "--http",
          "--detach",
          "--host",
          "127.0.0.1",
          "--port",
          String(port),
          "--cwd",
          workspace,
          "--plugins-dir",
          pluginsDir,
          "--log-file",
          logFile,
        ],
        { timeout: 15_000 },
      );

      const match = startRes.stdout.match(
        /Detached HTTP server ready \(pid=(\d+), url=(http:\/\/127\.0\.0\.1:\d+\/mcp), log=(.+)\)/,
      );
      assert.ok(match, `Unexpected stdout: ${startRes.stdout}`);
      detachedPid = Number(match[1]);
      const url = match[2];
      assert.equal(match[3], logFile);
      assert.ok(isAlive(detachedPid));

      // Verify /health responds immediately after parent exits
      const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as { status?: string; tools?: string[] };
      assert.equal(healthJson.status, "ok");
      assert.ok(healthJson.tools?.includes("bash"));

      // Verify log file contents and mode (POSIX)
      assert.equal(existsSync(logFile), true);
      const logContent = readFileSync(logFile, "utf-8");
      assert.match(logContent, /HTTP server listening at/);
      if (process.platform !== "win32") {
        assert.equal(statSync(logFile).mode & 0o777, 0o600);
      }

      // Verify MCP works end-to-end and PI_MCP_DETACH_CHILD is cleared from child env
      const client = new Client({ name: "detach-test-client", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(url));
      try {
        await client.connect(transport);
        const result = await client.callTool({
          name: "bash",
          arguments: { command: 'printf "val=%s" "${PI_MCP_DETACH_CHILD:-}"' },
        });
        const text = getFirstText(result as { content: Array<{ type: string; text?: string }> });
        assert.equal(text.trim(), "val=");
      } finally {
        await transport.close().catch(() => {});
        await client.close().catch(() => {});
      }

      // 4. Starting a second detached server on the same occupied port fails instead of fake success
      const conflictLog = path.join(logDir, "conflict.log");
      await assert.rejects(
        () =>
          execFileAsync(
            process.execPath,
            [
              cliPath,
              "--http",
              "--detach",
              "--host",
              "127.0.0.1",
              "--port",
              String(port),
              "--cwd",
              workspace,
              "--plugins-dir",
              pluginsDir,
              "--log-file",
              conflictLog,
            ],
            { timeout: 15_000 },
          ),
        (err: unknown) => {
          const stderr = (err as { stderr?: string }).stderr ?? "";
          return /EADDRINUSE|in use/i.test(stderr) && stderr.includes(conflictLog);
        },
      );

      // 5. SIGTERM cleanly stops the detached server
      process.kill(detachedPid, "SIGTERM");
      const exited = await waitForExit(detachedPid, 5000);
      assert.equal(exited, true, `Detached process ${detachedPid} did not exit after SIGTERM`);
      detachedPid = undefined;

      // 6. Pre-set PI_MCP_DETACH_CHILD=1 from an IPC-connected caller still detaches properly
      const ipcPort = await getFreePort();
      const ipcLog = path.join(logDir, "ipc-caller.log");
      const ipcMessages: unknown[] = [];
      let ipcStdout = "";
      let ipcStderr = "";
      const ipcExitCode = await new Promise<number | null>((resolve, reject) => {
        const caller = spawn(
          process.execPath,
          [
            cliPath,
            "--http",
            "--detach",
            "--host",
            "127.0.0.1",
            "--port",
            String(ipcPort),
            "--cwd",
            workspace,
            "--plugins-dir",
            pluginsDir,
            "--log-file",
            ipcLog,
          ],
          {
            stdio: ["ignore", "pipe", "pipe", "ipc"],
            env: { ...process.env, PI_MCP_DETACH_CHILD: "1" },
          },
        );
        const timer = setTimeout(() => {
          caller.kill("SIGTERM");
          reject(new Error("Caller with IPC + PI_MCP_DETACH_CHILD=1 did not detach and exit"));
        }, 15_000);
        caller.stdout?.on("data", (chunk) => {
          ipcStdout += String(chunk);
        });
        caller.stderr?.on("data", (chunk) => {
          ipcStderr += String(chunk);
        });
        caller.on("message", (msg) => ipcMessages.push(msg));
        caller.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        caller.once("close", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      assert.equal(ipcExitCode, 0, `Unexpected exit=${ipcExitCode}, stderr=${ipcStderr}`);
      assert.deepEqual(ipcMessages, []);
      const ipcMatch = ipcStdout.match(/Detached HTTP server ready \(pid=(\d+),/);
      assert.ok(ipcMatch, `Unexpected stdout: ${ipcStdout}`);
      detachedPid = Number(ipcMatch[1]);
      assert.ok(isAlive(detachedPid));
      process.kill(detachedPid, "SIGTERM");
      assert.equal(await waitForExit(detachedPid, 5000), true);
      detachedPid = undefined;
    } finally {
      if (detachedPid !== undefined && isAlive(detachedPid)) {
        try {
          process.kill(detachedPid, "SIGTERM");
        } catch {
          // Ignore cleanup errors.
        }
        await waitForExit(detachedPid, 3000);
        if (isAlive(detachedPid)) {
          try {
            process.kill(detachedPid, "SIGKILL");
          } catch {
            // Ignore cleanup errors.
          }
        }
      }
    }
  });
});
