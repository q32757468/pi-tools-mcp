import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { buildSessionContext, resizeImage } from "./compat/pi-coding-agent.js";
import { createDefaultConfig, PROJECT_ROOT } from "./config.js";
import { discoverExtensionEntries } from "./extension-loader.js";
import { PiToolRuntime } from "./runtime.js";

function createTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function createTinyPngBuffer(): Buffer {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
}

describe("extension compatibility", () => {
  const cleanupPaths: string[] = [];

  afterEach(() => {
    while (cleanupPaths.length > 0) {
      const target = cleanupPaths.pop();
      if (target && existsSync(target)) {
        rmSync(target, { recursive: true, force: true });
      }
    }
  });

  it("exports buildSessionContext stub and resizeImage with dimensions from pi-coding-agent compat", async () => {
    const sessionCtx = buildSessionContext([{ type: "message" }]);
    assert.deepEqual(sessionCtx.messages, []);
    assert.equal(sessionCtx.model, null);
    assert.equal(typeof sessionCtx.thinkingLevel, "string");

    const resized = await resizeImage(new Uint8Array(createTinyPngBuffer()), "image/png", {
      maxWidth: 2000,
      maxHeight: 2000,
    });
    assert.ok(resized);
    assert.equal(resized.width, 1);
    assert.equal(resized.height, 1);
    assert.equal(resized.mimeType, "image/png");
    assert.ok(resized.data.length > 0);

    const invalid = await resizeImage(new Uint8Array(Buffer.from("not-an-image")), "image/png");
    assert.equal(invalid, undefined);

    // Exercise actual downscaling path and verify reported dimensions match decoded image.
    const photon = await import("@silvia-odwyer/photon-node");
    const big = new photon.PhotonImage(new Uint8Array(300 * 150 * 4), 300, 150);
    let bigPngBytes: Uint8Array;
    try {
      bigPngBytes = big.get_bytes();
    } finally {
      big.free();
    }
    const downscaled = await resizeImage(bigPngBytes, "image/png", { maxWidth: 100, maxHeight: 100 });
    assert.ok(downscaled);
    assert.equal(downscaled.width, 100);
    assert.equal(downscaled.height, 50);
    const decoded = photon.PhotonImage.new_from_byteslice(new Uint8Array(Buffer.from(downscaled.data, "base64")));
    try {
      assert.equal(decoded.get_width(), 100);
      assert.equal(decoded.get_height(), 50);
    } finally {
      decoded.free();
    }

    // Non-string mimeType, invalid resize dimensions, and impossible maxBytes return undefined.
    assert.equal(await resizeImage(bigPngBytes, undefined as unknown as string), undefined);
    assert.equal(await resizeImage(bigPngBytes, "image/png", { maxWidth: 0, maxHeight: 100 }), undefined);
    assert.equal(await resizeImage(bigPngBytes, "image/png", { maxWidth: 100, maxHeight: 100, maxBytes: 10 }), undefined);

    // Non-inline BMP format converts to PNG with accurate dimensions.
    const bmp = Buffer.alloc(58);
    bmp.write("BM", 0, "ascii");
    bmp.writeUInt32LE(bmp.length, 2);
    bmp.writeUInt32LE(54, 10);
    bmp.writeUInt32LE(40, 14);
    bmp.writeInt32LE(1, 18);
    bmp.writeInt32LE(1, 22);
    bmp.writeUInt16LE(1, 26);
    bmp.writeUInt16LE(24, 28);
    bmp.writeUInt32LE(4, 34);
    const convertedBmp = await resizeImage(bmp, "image/bmp", { maxWidth: 100, maxHeight: 100 });
    assert.ok(convertedBmp);
    assert.equal(convertedBmp.mimeType, "image/png");
    assert.equal(convertedBmp.width, 1);
    assert.equal(convertedBmp.height, 1);
  });

  it("resolves dynamic import() aliases in standalone .mjs and multi-file ESM submodules", async () => {
    const workspace = createTempDir("pi-mcp-dynimport-ws-");
    const pluginsDir = createTempDir("pi-mcp-dynimport-plugins-");
    cleanupPaths.push(workspace, pluginsDir);

    // Case 1: standalone .mjs extension with only dynamic import()
    const dynOnlyDir = path.join(pluginsDir, "extensions", "dyn-only");
    mkdirSync(dynOnlyDir, { recursive: true });
    writeFileSync(
      path.join(dynOnlyDir, "index.mjs"),
      `
export default function (pi) {
  pi.registerTool({
    name: "dyn_only_probe",
    label: "Dyn Only Probe",
    description: "Verify dynamic import alias in .mjs",
    parameters: { type: "object", properties: {} },
    async execute() {
      const mod = await import("@earendil-works/pi-coding-agent");
      return {
        content: [{ type: "text", text: JSON.stringify({ hasResize: typeof mod.resizeImage === "function", hasBuild: typeof mod.buildSessionContext === "function" }) }],
        details: {},
      };
    },
  });
}
`,
      "utf-8",
    );

    // Case 2: multi-file ESM where index.js imports a relative submodule containing only dynamic import()
    const multiDir = path.join(pluginsDir, "extensions", "multi-esm");
    mkdirSync(multiDir, { recursive: true });
    writeFileSync(
      path.join(multiDir, "helper.js"),
      `
export async function loadCompat() {
  const mod = await import("@earendil-works/pi-coding-agent");
  return { hasResize: typeof mod.resizeImage === "function", hasBuild: typeof mod.buildSessionContext === "function" };
}
`,
      "utf-8",
    );
    writeFileSync(
      path.join(multiDir, "index.js"),
      `
import { Type } from "typebox";
import { loadCompat } from "./helper.js";

export default function (pi) {
  pi.registerTool({
    name: "multi_esm_probe",
    label: "Multi ESM Probe",
    description: "Verify dynamic import alias in relative submodule",
    parameters: Type.Object({}),
    async execute() {
      return {
        content: [{ type: "text", text: JSON.stringify(await loadCompat()) }],
        details: {},
      };
    },
  });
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
      for (const toolName of ["dyn_only_probe", "multi_esm_probe"]) {
        const res = await runtime.callMcpTool(toolName, {});
        assert.equal(res.isError, undefined, `${toolName} failed: ${JSON.stringify(res.content)}`);
        const text = res.content.find((c) => c.type === "text");
        assert.ok(text && text.type === "text");
        assert.deepEqual(JSON.parse(text.text), { hasResize: true, hasBuild: true });
      }
    } finally {
      await runtime.dispose();
    }
  });

  it("provides sessionManager, modelRegistry, and forwarded AbortSignal to extensions", async () => {
    const workspace = createTempDir("pi-mcp-compat-ws-");
    const pluginsDir = createTempDir("pi-mcp-compat-plugins-");
    const extDir = path.join(pluginsDir, "extensions", "compat-probe");
    cleanupPaths.push(workspace, pluginsDir);

    mkdirSync(extDir, { recursive: true });
    writeFileSync(
      path.join(extDir, "index.js"),
      `
import { buildSessionContext, resizeImage } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi) {
  let startReport = null;

  pi.on("session_start", (_event, ctx) => {
    const branch = ctx.sessionManager.getBranch();
    const sessionCtx = buildSessionContext(branch);
    startReport = {
      hasSessionId: typeof ctx.sessionManager.getSessionId() === "string" && ctx.sessionManager.getSessionId().length > 0,
      branchLength: branch.length,
      entriesLength: ctx.sessionManager.getEntries().length,
      leafId: ctx.sessionManager.getLeafId(),
      sessionFile: ctx.sessionManager.getSessionFile() ?? null,
      messagesLength: sessionCtx.messages.length,
      availableModels: ctx.modelRegistry.getAvailable().length,
      allModels: ctx.modelRegistry.getAll().length,
      foundModel: ctx.modelRegistry.find("openai", "gpt-5") ?? null,
      isUsingOAuth: ctx.modelRegistry.isUsingOAuth({}),
    };
  });

  pi.registerTool({
    name: "compat_probe",
    label: "Compat Probe",
    description: "Inspect extension compatibility stubs",
    parameters: Type.Object({}),
    async execute(_id, _params, signal, _onUpdate, ctx) {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders({});
      const providerAuth = await ctx.modelRegistry.getProviderAuth("deepseek");
      const pngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      const resized = await resizeImage(new Uint8Array(pngBytes), "image/png", { maxWidth: 100, maxHeight: 100 });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              startReport,
              sameSignal: ctx.signal === signal && signal instanceof AbortSignal,
              aborted: ctx.signal?.aborted ?? null,
              authOk: auth.ok,
              providerAuth: providerAuth ?? null,
              resizedDims: resized ? { width: resized.width, height: resized.height, mimeType: resized.mimeType } : null,
            }),
          },
        ],
        details: {},
      };
    },
  });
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
      const diag = runtime.getDiagnostics();
      assert.deepEqual(diag.extensionErrors, []);

      const controller = new AbortController();
      const res = await runtime.callMcpTool("compat_probe", {}, controller.signal);
      assert.equal(res.isError, undefined);
      const textBlock = res.content.find((c) => c.type === "text");
      assert.ok(textBlock && textBlock.type === "text");
      const payload = JSON.parse(textBlock.text) as {
        startReport: Record<string, unknown>;
        sameSignal: boolean;
        aborted: boolean | null;
        authOk: boolean;
        providerAuth: unknown;
        resizedDims: { width: number; height: number; mimeType: string } | null;
      };

      assert.deepEqual(payload.startReport, {
        hasSessionId: true,
        branchLength: 0,
        entriesLength: 0,
        leafId: null,
        sessionFile: null,
        messagesLength: 0,
        availableModels: 0,
        allModels: 0,
        foundModel: null,
        isUsingOAuth: false,
      });
      assert.equal(payload.sameSignal, true);
      assert.equal(payload.aborted, false);
      assert.equal(payload.authOk, false);
      assert.equal(payload.providerAuth, null);
      assert.deepEqual(payload.resizedDims, { width: 1, height: 1, mimeType: "image/png" });
    } finally {
      await runtime.dispose();
    }
  });

  it("normalizes pi.extensions directory manifest entries to concrete script files", () => {
    const workspace = createTempDir("pi-mcp-manifest-ws-");
    const pluginsDir = createTempDir("pi-mcp-manifest-plugins-");
    cleanupPaths.push(workspace, pluginsDir);

    // Case 1: pi.extensions points to "./dist" containing index.js
    const pkgWithIndex = path.join(pluginsDir, "extensions", "pkg-dist-index");
    mkdirSync(path.join(pkgWithIndex, "dist"), { recursive: true });
    writeFileSync(path.join(pkgWithIndex, "package.json"), JSON.stringify({ pi: { extensions: ["./dist"] } }), "utf-8");
    writeFileSync(path.join(pkgWithIndex, "dist", "index.js"), "export default () => {};\n", "utf-8");

    // Case 2: pi.extensions points to "./exts" containing loose .mjs script files
    const pkgWithLoose = path.join(pluginsDir, "extensions", "pkg-loose-dir");
    mkdirSync(path.join(pkgWithLoose, "exts"), { recursive: true });
    writeFileSync(path.join(pkgWithLoose, "package.json"), JSON.stringify({ pi: { extensions: ["./exts"] } }), "utf-8");
    writeFileSync(path.join(pkgWithLoose, "exts", "tool-a.mjs"), "export default () => {};\n", "utf-8");

    // Case 3: pi.extensions points to "." (self-reference) without infinite recursion
    const pkgWithSelf = path.join(pluginsDir, "extensions", "pkg-self");
    mkdirSync(pkgWithSelf, { recursive: true });
    writeFileSync(path.join(pkgWithSelf, "package.json"), JSON.stringify({ pi: { extensions: ["."] } }), "utf-8");
    writeFileSync(path.join(pkgWithSelf, "index.js"), "export default () => {};\n", "utf-8");

    const discovered = discoverExtensionEntries(workspace, pluginsDir);
    const entryPaths = discovered.map((d) => d.entryPath).sort();

    assert.deepEqual(
      entryPaths,
      [
        path.join(pkgWithIndex, "dist", "index.js"),
        path.join(pkgWithLoose, "exts", "tool-a.mjs"),
        path.join(pkgWithSelf, "index.js"),
      ].sort(),
    );
  });

  it("respects explicit empty, broken, and cyclic nested pi.extensions manifests without falling back to loose files", () => {
    const workspace = createTempDir("pi-mcp-manifest-edge-ws-");
    const pluginsDir = createTempDir("pi-mcp-manifest-edge-plugins-");
    cleanupPaths.push(workspace, pluginsDir);

    // Case 1: nested empty manifest
    const pkgEmpty = path.join(pluginsDir, "extensions", "pkg-empty");
    mkdirSync(path.join(pkgEmpty, "sub"), { recursive: true });
    writeFileSync(path.join(pkgEmpty, "package.json"), JSON.stringify({ pi: { extensions: ["./sub"] } }), "utf-8");
    writeFileSync(path.join(pkgEmpty, "sub", "package.json"), JSON.stringify({ pi: { extensions: [] } }), "utf-8");
    writeFileSync(path.join(pkgEmpty, "sub", "helper.js"), "export default () => {};\n", "utf-8");

    // Case 2: nested broken manifest
    const pkgBroken = path.join(pluginsDir, "extensions", "pkg-broken");
    mkdirSync(path.join(pkgBroken, "sub"), { recursive: true });
    writeFileSync(path.join(pkgBroken, "package.json"), JSON.stringify({ pi: { extensions: ["./sub"] } }), "utf-8");
    writeFileSync(
      path.join(pkgBroken, "sub", "package.json"),
      JSON.stringify({ pi: { extensions: ["./missing.js"] } }),
      "utf-8",
    );
    writeFileSync(path.join(pkgBroken, "sub", "helper.js"), "export default () => {};\n", "utf-8");

    // Case 3: mutual manifest cycle A -> B -> A with loose helper.js in B
    const pkgA = path.join(pluginsDir, "extensions", "pkg-a");
    const pkgB = path.join(pluginsDir, "extensions", "pkg-b");
    mkdirSync(pkgA, { recursive: true });
    mkdirSync(pkgB, { recursive: true });
    writeFileSync(path.join(pkgA, "package.json"), JSON.stringify({ pi: { extensions: ["../pkg-b"] } }), "utf-8");
    writeFileSync(path.join(pkgB, "package.json"), JSON.stringify({ pi: { extensions: ["../pkg-a"] } }), "utf-8");
    writeFileSync(path.join(pkgB, "helper.js"), "export default () => {};\n", "utf-8");

    const discovered = discoverExtensionEntries(workspace, pluginsDir);
    assert.deepEqual(discovered, []);
  });

  it("handles empty string manifest, non-file index.js directory, and symlinked scripts safely", () => {
    const workspace = createTempDir("pi-mcp-manifest-nit-ws-");
    const pluginsDir = createTempDir("pi-mcp-manifest-nit-plugins-");
    cleanupPaths.push(workspace, pluginsDir);

    // Case 1: pi.extensions: "" must behave as empty manifest (not self-reference)
    const pkgEmptyStr = path.join(pluginsDir, "extensions", "pkg-empty-str");
    mkdirSync(pkgEmptyStr, { recursive: true });
    writeFileSync(path.join(pkgEmptyStr, "package.json"), JSON.stringify({ pi: { extensions: "" } }), "utf-8");
    writeFileSync(path.join(pkgEmptyStr, "index.js"), "export default () => {};\n", "utf-8");

    // Case 2: dist/index.js is a directory; must skip it and discover sibling real.js
    const pkgDirIndex = path.join(pluginsDir, "extensions", "pkg-dir-index");
    mkdirSync(path.join(pkgDirIndex, "dist", "index.js"), { recursive: true });
    writeFileSync(path.join(pkgDirIndex, "package.json"), JSON.stringify({ pi: { extensions: ["./dist"] } }), "utf-8");
    writeFileSync(path.join(pkgDirIndex, "dist", "real.js"), "export default () => {};\n", "utf-8");

    // Case 3: symlinked loose script inside manifest-declared directory
    const targetDir = path.join(workspace, "ext-targets");
    mkdirSync(targetDir, { recursive: true });
    const targetScript = path.join(targetDir, "real-tool.js");
    writeFileSync(targetScript, "export default () => {};\n", "utf-8");
    const pkgSymlink = path.join(pluginsDir, "extensions", "pkg-symlink");
    mkdirSync(path.join(pkgSymlink, "exts"), { recursive: true });
    writeFileSync(path.join(pkgSymlink, "package.json"), JSON.stringify({ pi: { extensions: ["./exts"] } }), "utf-8");
    symlinkSync(targetScript, path.join(pkgSymlink, "exts", "linked-tool.js"));

    const discovered = discoverExtensionEntries(workspace, pluginsDir);
    assert.deepEqual(
      discovered.map((d) => d.entryPath).sort(),
      [
        path.join(pkgDirIndex, "dist", "real.js"),
        path.join(pkgSymlink, "exts", "linked-tool.js"),
      ].sort(),
    );
  });
});
