import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { Type } from "typebox";
import { createDefaultConfig, PROJECT_ROOT } from "./config.js";
import { PiToolRuntime } from "./runtime.js";
import { createFindToolDefinition } from "./tools/find.js";
import { createGrepToolDefinition } from "./tools/grep.js";
import { createPowerShellToolDefinition } from "./tools/powershell.js";
import { createReadToolDefinition } from "./tools/read.js";
import { validateToolArguments } from "./utils/schema-validate.js";

function getFirstText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.find((b) => b.type === "text")?.text ?? "";
}

/** Build a minimal uncompressed 24-bit BMP image of arbitrary size for image-resize/BMP-conversion tests. */
function createBmpBuffer(width: number, height: number): Buffer {
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelArraySize = rowStride * height;
  const fileSize = 54 + pixelArraySize;
  const buf = Buffer.alloc(fileSize);

  buf.write("BM", 0, "ascii");
  buf.writeUInt32LE(fileSize, 2);
  buf.writeUInt32LE(54, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(pixelArraySize, 34);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = 54 + y * rowStride + x * 3;
      buf[offset] = (x * 7) & 0xff;
      buf[offset + 1] = (y * 11) & 0xff;
      buf[offset + 2] = ((x + y) * 5) & 0xff;
    }
  }
  return buf;
}

describe("self-contained tools and Pi tool-extension compatibility", () => {
  const cleanupPaths: string[] = [];

  afterEach(() => {
    while (cleanupPaths.length > 0) {
      const target = cleanupPaths.pop();
      if (target && existsSync(target)) {
        rmSync(target, { recursive: true, force: true });
      }
    }
  });

  it("coerces loose argument types and rejects missing required fields cleanly", () => {
    const tool = {
      name: "sample_tool",
      parameters: Type.Object({
        path: Type.String(),
        limit: Type.Optional(Type.Number()),
        flag: Type.Optional(Type.Boolean()),
        tags: Type.Optional(Type.Array(Type.String())),
      }),
    };

    const valid = validateToolArguments(tool, {
      path: "src/index.ts",
      limit: "25",
      flag: "true",
      tags: "alpha",
    });
    assert.deepEqual(valid, {
      path: "src/index.ts",
      limit: 25,
      flag: true,
      tags: ["alpha"],
    });

    const withNullOptional = validateToolArguments(tool, {
      path: "a.txt",
      limit: null,
      flag: null,
    });
    assert.deepEqual(withNullOptional, { path: "a.txt" });

    assert.throws(
      () => validateToolArguments(tool, { limit: 10 }),
      /Invalid arguments for tool "sample_tool".*path: missing required property/s,
    );
  });

  it("handles edit BOM/CRLF preservation, multi-edits, fuzzy matching, and error cases", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "pi-mcp-edit-"));
    const pluginsDir = mkdtempSync(path.join(tmpdir(), "pi-mcp-edit-plugins-"));
    cleanupPaths.push(workspace, pluginsDir);

    const filePath = path.join(workspace, "crlf.txt");
    writeFileSync(filePath, "\uFEFFalpha\r\nbeta  \r\ngamma\r\n", "utf-8");

    const config = createDefaultConfig(PROJECT_ROOT);
    config.cwd = workspace;
    config.pluginsDir = pluginsDir;

    const runtime = new PiToolRuntime(config);
    await runtime.initialize();
    try {
      const res = await runtime.callMcpTool("edit", {
        path: "crlf.txt",
        edits: [
          { oldText: "alpha", newText: "ALPHA" },
          // Trailing spaces after "beta" cause exact match on "beta\ngamma" to miss and fall back to fuzzy match.
          { oldText: "beta\ngamma", newText: "BETA\ngamma" },
        ],
      });
      assert.equal(res.isError, undefined);

      const updated = readFileSync(filePath, "utf-8");
      assert.ok(updated.startsWith("\uFEFF"));
      assert.equal(updated, "\uFEFFALPHA\r\nBETA\r\ngamma\r\n");

      // Duplicate occurrence error
      writeFileSync(path.join(workspace, "dup.txt"), "same\nsame\n", "utf-8");
      const dupErr = await runtime.callMcpTool("edit", {
        path: "dup.txt",
        edits: [{ oldText: "same", newText: "other" }],
      });
      assert.equal(dupErr.isError, true);
      assert.match(getFirstText(dupErr), /Found 2 occurrences of the text/);
    } finally {
      await runtime.dispose();
    }
  });

  it("converts BMP and resizes oversized images with dimension coordinate hints", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "pi-mcp-img-"));
    const pluginsDir = mkdtempSync(path.join(tmpdir(), "pi-mcp-img-plugins-"));
    cleanupPaths.push(workspace, pluginsDir);

    writeFileSync(path.join(workspace, "wide.bmp"), createBmpBuffer(120, 60));

    const config = createDefaultConfig(PROJECT_ROOT);
    config.cwd = workspace;
    config.pluginsDir = pluginsDir;
    config.modelContext.imageResize = {
      autoResize: true,
      maxWidth: 40,
      maxHeight: 40,
      maxBytes: 1024 * 1024,
      jpegQuality: 80,
    };

    const runtime = new PiToolRuntime(config);
    await runtime.initialize();
    try {
      const res = await runtime.callMcpTool("read", { path: "wide.bmp" });
      assert.equal(res.isError, undefined);
      const text = getFirstText(res);
      assert.match(text, /converted from image\/bmp/i);
      assert.match(text, /original 120x60, displayed at 40x20\. Multiply coordinates by 3\.00/);
      const img = res.content.find((b) => b.type === "image");
      assert.ok(img && img.type === "image" && img.data.length > 0);
    } finally {
      await runtime.dispose();
    }
  });

  it("handles bash non-zero exit codes, timeouts, and find/grep gitignore + fallback paths", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "pi-mcp-tools-"));
    const pluginsDir = mkdtempSync(path.join(tmpdir(), "pi-mcp-tools-plugins-"));
    cleanupPaths.push(workspace, pluginsDir);

    mkdirSync(path.join(workspace, "src"), { recursive: true });
    mkdirSync(path.join(workspace, "ignored-dir"), { recursive: true });
    writeFileSync(path.join(workspace, ".gitignore"), "ignored-dir/\n*.log\n", "utf-8");
    writeFileSync(path.join(workspace, "src", "app.ts"), "export const needleValue = 42;\nline two\n", "utf-8");
    writeFileSync(path.join(workspace, "ignored-dir", "secret.ts"), "export const needleValue = 99;\n", "utf-8");
    writeFileSync(path.join(workspace, "debug.log"), "needleValue in log\n", "utf-8");

    const config = createDefaultConfig(PROJECT_ROOT);
    config.cwd = workspace;
    config.pluginsDir = pluginsDir;

    const runtime = new PiToolRuntime(config);
    await runtime.initialize();
    try {
      // Non-zero bash exit code propagates isError and structuredContent.exit_code
      const failBash = await runtime.callMcpTool("bash", { command: "echo failing && exit 7" });
      assert.equal(failBash.isError, true);
      assert.match(getFirstText(failBash), /failing/);
      assert.equal((failBash.structuredContent as { exit_code: number } | undefined)?.exit_code, 7);

      // Timeout
      const timeoutBash = await runtime.callMcpTool("bash", { command: "sleep 2", timeout: 0.1 });
      assert.equal(timeoutBash.isError, true);
      assert.match(getFirstText(timeoutBash), /timed out/i);

      // Grep & Find respect .gitignore
      const grepRes = await runtime.callMcpTool("grep", { pattern: "needleValue", path: "." });
      assert.equal(grepRes.isError, undefined);
      assert.match(getFirstText(grepRes), /src\/app\.ts:1: export const needleValue = 42;/);
      assert.doesNotMatch(getFirstText(grepRes), /ignored-dir/);
      assert.doesNotMatch(getFirstText(grepRes), /debug\.log/);

      const findRes = await runtime.callMcpTool("find", { pattern: "*.ts", path: "." });
      assert.equal(findRes.isError, undefined);
      assert.match(getFirstText(findRes), /src\/app\.ts/);
      assert.doesNotMatch(getFirstText(findRes), /ignored-dir/);
    } finally {
      await runtime.dispose();
    }

    // Explicitly exercise Node-only fallback for grep (with injected operations) and find
    const fallbackGrep = createGrepToolDefinition(workspace, {
      operations: {
        isDirectory: (p) => existsSync(p) && !p.endsWith(".ts") && !p.endsWith(".log"),
        readFile: async (p) => readFileSync(p, "utf-8"),
      },
    });
    const fallbackRes = await fallbackGrep.execute(
      "fb-1",
      { pattern: "needleValue", literal: true, context: 1 },
      undefined,
      undefined,
      {} as never,
    );
    assert.match(getFirstText(fallbackRes), /src\/app\.ts:1: export const needleValue = 42;/);
    assert.match(getFirstText(fallbackRes), /src\/app\.ts-2- line two/);
    assert.doesNotMatch(getFirstText(fallbackRes), /ignored-dir/);

    const fallbackFind = createFindToolDefinition(workspace);
    const findOut = await fallbackFind.execute("fb-2", { pattern: "**/*.ts" }, undefined, undefined, {} as never);
    assert.match(getFirstText(findOut), /src\/app\.ts/);
  });

  it("supports standard Pi tool extensions using pi-ai Type/StringEnum, pi-tui renderers, pi.exec, events, and hooks", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "pi-mcp-ext-ws-"));
    const pluginsDir = mkdtempSync(path.join(tmpdir(), "pi-mcp-ext-plugins-"));
    const extSubDir = path.join(pluginsDir, "extensions", "rich-tool-plugin");
    mkdirSync(extSubDir, { recursive: true });
    cleanupPaths.push(workspace, pluginsDir);

    writeFileSync(path.join(workspace, "hello.txt"), "world", "utf-8");

    // Uses async factory, pi-ai (Type + StringEnum), pi-tui (Text in renderCall/renderResult),
    // pi-coding-agent helpers (defineTool, truncateHead, formatSize, withFileMutationQueue,
    // getAgentDir, isToolCallEventType, createReadTool), pi.exec, pi.events, and tool_call/tool_result hooks.
    writeFileSync(
      path.join(extSubDir, "index.ts"),
      `import { StringEnum, Type } from "@earendil-works/pi-ai";
import {
  createReadTool,
  DEFAULT_MAX_LINES,
  defineTool,
  type ExtensionAPI,
  formatSize,
  getAgentDir,
  isToolCallEventType,
  truncateHead,
  withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import path from "node:path";

const richTool = defineTool({
  name: "rich_probe",
  label: "Rich Probe",
  description: "Exercises Pi tool extension helpers",
  parameters: Type.Object({
    mode: StringEnum(["exec", "read", "event"] as const),
    count: Type.Optional(Type.Number()),
    note: Type.Optional(Type.String()),
  }),
  async execute(_id, params, _signal, _onUpdate, ctx) {
    if (params.mode === "exec") {
      const out = await thisExec("node", ["-e", "process.stdout.write('ok:' + process.argv[1])", String(params.count ?? 0)]);
      return {
        content: [{ type: "text", text: out.stdout + "|" + formatSize(1024) + "|" + DEFAULT_MAX_LINES + "|" + path.basename(getAgentDir()) }],
        details: {},
      };
    }
    if (params.mode === "read") {
      const r = createReadTool(ctx.cwd);
      const readRes = await withFileMutationQueue(path.join(ctx.cwd, "hello.txt"), () =>
        r.execute("nested", { path: "hello.txt" }),
      );
      const txt = readRes.content.find((b) => b.type === "text")?.text ?? "";
      return {
        content: [{ type: "text", text: truncateHead(txt, { maxLines: 5 }).content + ":" + (params.note ?? "") }],
        details: {},
      };
    }
    thisEvents.emit("probe", { count: params.count ?? 0 });
    return {
      content: [{ type: "text", text: "emitted" }],
      details: {},
    };
  },
  renderCall(args) {
    return new Text(args.mode);
  },
  renderResult() {
    return new Text("done");
  },
});

let thisExec: ExtensionAPI["exec"];
let thisEvents: ExtensionAPI["events"];

export default async function (pi: ExtensionAPI) {
  await Promise.resolve();
  thisExec = pi.exec;
  thisEvents = pi.events;

  let lastEventCount = -1;
  pi.events.on("probe", (payload) => {
    lastEventCount = (payload as { count: number }).count;
  });

  pi.on("tool_call", (event) => {
    if (isToolCallEventType("rich_probe", event) && event.input.mode === "read") {
      return { input: { ...event.input, note: "rewritten" } };
    }
  });

  pi.on("tool_result", (event) => {
    if (event.toolName === "rich_probe" && event.input.mode === "event") {
      return { content: [{ type: "text", text: "hooked-event:" + lastEventCount }] };
    }
  });

  pi.registerTool(richTool);
}
`,
      "utf-8",
    );

    const config = createDefaultConfig(PROJECT_ROOT);
    config.cwd = workspace;
    config.pluginsDir = pluginsDir;

    const runtime = new PiToolRuntime(config);
    await runtime.initialize();
    try {
      assert.deepEqual(runtime.getDiagnostics().extensionErrors, []);

      // 1. Loose coercion ("3" -> 3) + pi.exec + helpers
      const execRes = await runtime.callMcpTool("rich_probe", { mode: "exec", count: "3", note: null });
      assert.equal(execRes.isError, undefined);
      assert.equal(getFirstText(execRes), "ok:3|1.0KB|2000|agent");

      // 2. tool_call input rewrite + createReadTool + withFileMutationQueue + truncateHead
      const readRes = await runtime.callMcpTool("rich_probe", { mode: "read" });
      assert.equal(readRes.isError, undefined);
      assert.equal(getFirstText(readRes), "world:rewritten");

      // 3. pi.events + tool_result hook override
      const evtRes = await runtime.callMcpTool("rich_probe", { mode: "event", count: 9 });
      assert.equal(evtRes.isError, undefined);
      assert.equal(getFirstText(evtRes), "hooked-event:9");

      // 4. Schema validation failure returns isError=true cleanly
      const badRes = await runtime.callMcpTool("rich_probe", { mode: "invalid" });
      assert.equal(badRes.isError, true);
      assert.match(getFirstText(badRes), /Invalid arguments for tool "rich_probe"/);
    } finally {
      await runtime.dispose();
    }
  });

  it("verifies bash large-output temp file truncation, read pagination, ls limits, and powershell execution/error behavior", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "pi-mcp-extra-ws-"));
    const pluginsDir = mkdtempSync(path.join(tmpdir(), "pi-mcp-extra-plugins-"));
    cleanupPaths.push(workspace, pluginsDir);

    // Prepare empty dir and populated dir for ls
    const emptySub = path.join(workspace, "empty-dir");
    const listSub = path.join(workspace, "list-dir");
    mkdirSync(emptySub, { recursive: true });
    mkdirSync(listSub, { recursive: true });
    writeFileSync(path.join(listSub, "a.txt"), "1", "utf-8");
    writeFileSync(path.join(listSub, "b.txt"), "2", "utf-8");
    writeFileSync(path.join(listSub, "c.txt"), "3", "utf-8");

    // Prepare 2500-line file for default 2000-line read pagination
    const manyLines = Array.from({ length: 2500 }, (_, i) => `L${i + 1}`).join("\n");
    writeFileSync(path.join(workspace, "long.txt"), manyLines, "utf-8");

    const config = createDefaultConfig(PROJECT_ROOT);
    config.cwd = workspace;
    config.pluginsDir = pluginsDir;

    const runtime = new PiToolRuntime(config);
    await runtime.initialize();
    try {
      // 1. ls empty directory & limit truncation
      const emptyLs = await runtime.callMcpTool("ls", { path: "empty-dir" });
      assert.equal(emptyLs.isError, undefined);
      assert.equal(getFirstText(emptyLs), "(empty directory)");

      const limitedLs = await runtime.callMcpTool("ls", { path: "list-dir", limit: 2 });
      assert.equal(limitedLs.isError, undefined);
      assert.match(getFirstText(limitedLs), /a\.txt\nb\.txt/);
      assert.match(getFirstText(limitedLs), /2 entries limit reached/);

      // 2. read natural 2000-line truncation & continuation hint
      const longRead = await runtime.callMcpTool("read", { path: "long.txt" });
      assert.equal(longRead.isError, undefined);
      const longText = getFirstText(longRead);
      assert.match(longText, /^L1\n/);
      assert.match(longText, /Showing lines 1-2000 of 2500\. Use offset=2001 to continue\./);

      const contRead = await runtime.callMcpTool("read", { path: "long.txt", offset: 2001 });
      assert.equal(contRead.isError, undefined);
      assert.match(getFirstText(contRead), /^L2001\n/);
      assert.match(getFirstText(contRead), /L2500$/);

      // 3. bash large output (>2000 lines) truncates model-facing text with temp file while structuredContent keeps up to 1 MiB
      const bigBash = await runtime.callMcpTool("bash", {
        command: "seq 1 2200",
      });
      assert.equal(bigBash.isError, undefined);
      const bigText = getFirstText(bigBash);
      assert.match(bigText, /2200/);
      const matchPath = /Showing lines 201-2200 of 2200\. Full output: ([^\]]+)\]/.exec(bigText);
      assert.ok(matchPath && existsSync(matchPath[1]));
      if (matchPath) {
        cleanupPaths.push(matchPath[1]);
        const fullLog = readFileSync(matchPath[1], "utf-8");
        assert.match(fullLog, /^1\n/);
        assert.match(fullLog, /\n2200\n?$/);
      }
      const structured = bigBash.structuredContent as { output?: string; truncated?: boolean } | undefined;
      assert.equal(structured?.truncated, false);
      assert.match(structured?.output ?? "", /^1\n/);

      // 4. powershell on non-Windows reports platform error cleanly; on Windows executes normally
      const psResult = await runtime.callMcpTool("powershell", { command: "Write-Output ok" });
      if (process.platform !== "win32") {
        assert.equal(psResult.isError, true);
        assert.match(getFirstText(psResult), /only available on Windows/);
      } else {
        assert.equal(psResult.isError, undefined);
        assert.match(getFirstText(psResult), /ok/);
      }
    } finally {
      await runtime.dispose();
    }

    // 5. powershell execution pipeline verified with injected operations + session env
    let capturedCmd = "";
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const psDef = createPowerShellToolDefinition(workspace, {
      exposeSessionEnvironment: true,
      operations: {
        async exec(cmd, _cwd, opts) {
          capturedCmd = cmd;
          capturedEnv = opts.env;
          opts.onData(Buffer.from("ps-output-ok\n"));
          return { exitCode: 0, cancelled: false };
        },
      },
    });
    const psOut = await psDef.execute("ps-1", { command: "Get-Location" }, undefined, undefined, {
      cwd: workspace,
      model: {
        id: "ps-model",
        name: "PS",
        api: "openai-responses",
        provider: "ps-prov",
        baseUrl: "http://localhost",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 4096,
      },
      thinkingLevel: "low",
    } as never);
    assert.equal(capturedCmd, "Get-Location");
    assert.equal(capturedEnv?.PI_PROVIDER, "ps-prov");
    assert.equal(capturedEnv?.PI_MODEL, "ps-model");
    assert.equal(capturedEnv?.PI_REASONING_LEVEL, "low");
    assert.match(getFirstText(psOut), /ps-output-ok/);
    assert.equal((psOut.structuredContent as { exit_code?: number } | undefined)?.exit_code, 0);
  });

  it("keeps image attachment and marks details when model only accepts text input", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "pi-mcp-text-model-img-"));
    cleanupPaths.push(workspace);

    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==",
      "base64",
    );
    const imgPath = path.join(workspace, "tiny.png");
    writeFileSync(imgPath, png1x1);

    const readDef = createReadToolDefinition(workspace);
    const result = await readDef.execute("read-img-text-model", { path: imgPath }, undefined, undefined, {
      cwd: workspace,
      model: { id: "text-only", input: ["text"] },
    } as never);

    assert.equal(getFirstText(result), "Read image file [image/png]");
    assert.equal(result.content.some((block) => block.type === "image"), true);
    assert.deepEqual(result.details, { imageUnsupportedByModel: "text-only" });
  });
});
