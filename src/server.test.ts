import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createDefaultConfig, getDefaultPluginsDir, loadConfig, PACKAGE_VERSION, PROJECT_ROOT } from "./config.js";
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

  it("exposes all 8 built-in tools and executes write, read, edit, ls, bash, and image read with configured context", async () => {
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
      assert.deepEqual(names, ["bash", "edit", "find", "grep", "ls", "powershell", "read", "write"]);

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
});
