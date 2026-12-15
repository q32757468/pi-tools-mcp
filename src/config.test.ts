import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  CONFIG_JSON_SCHEMA,
  CONFIG_SCHEMA_URL,
  validateConfigFile,
  validateConfigObject,
  writeDefaultConfigFile,
} from "./config.js";

test("CONFIG_JSON_SCHEMA describes all top-level and optional config keys", () => {
  assert.equal(CONFIG_JSON_SCHEMA.type, "object");
  assert.equal(CONFIG_JSON_SCHEMA.$id, CONFIG_SCHEMA_URL);
  assert.equal(CONFIG_JSON_SCHEMA.additionalProperties, false);
  const props = CONFIG_JSON_SCHEMA.properties;
  for (const key of ["$schema", "cwd", "pluginsDir", "modelContext", "bash", "outputLimits", "plugins", "http"]) {
    assert(key in props, `Missing schema property: ${key}`);
  }
  assert("shellPath" in props.bash.properties);
  assert("commandPrefix" in props.bash.properties);
  assert("allowedHosts" in props.http.properties);
});

test("writeDefaultConfigFile protects existing files unless force is true", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-tools-mcp-cfg-"));
  try {
    const target = path.join(dir, "pi-mcp.config.json");
    writeDefaultConfigFile(target);
    const validation = validateConfigFile(target);
    assert.equal(validation.valid, true, `Default config should be valid: ${validation.errors.join("; ")}`);

    // Overwrite without force should throw
    assert.throws(() => writeDefaultConfigFile(target), /already exists/);

    // Modify file and verify force overwrites
    writeFileSync(target, '{"cwd": "/custom"}\n', "utf-8");
    writeDefaultConfigFile(target, { force: true });
    const parsed = JSON.parse(readFileSync(target, "utf-8")) as Record<string, unknown>;
    assert.equal(parsed.$schema, CONFIG_SCHEMA_URL);
    assert.equal(parsed.pluginsDir, "~/.pi-tools-mcp/plugins");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateConfigObject catches unknown keys, bad types, enums, and emits non-localhost warning", () => {
  const bad = validateConfigObject({
    unknownRoot: true,
    modelContext: {
      thinkingLevel: "ultra",
      contextWindow: -10,
      imageResize: {
        jpegQuality: 150,
      },
    },
    plugins: {
      allowToolCallHook: true, // typo
    },
    http: {
      host: "0.0.0.0",
      port: 70000,
    },
  });
  assert.equal(bad.valid, false);
  assert(bad.errors.some((e) => e.includes("unknownRoot")));
  assert(bad.errors.some((e) => e.includes("modelContext.thinkingLevel")));
  assert(bad.errors.some((e) => e.includes("modelContext.contextWindow")));
  assert(bad.errors.some((e) => e.includes("modelContext.imageResize.jpegQuality")));
  assert(
    bad.errors.some((e) => e.includes("plugins.allowToolCallHook") && e.includes('did you mean "plugins.allowToolCallHooks"')),
    `Expected typo suggestion in: ${bad.errors.join("; ")}`,
  );
  assert(bad.errors.some((e) => e.includes("http.port")));
  assert(bad.warnings.some((w) => w.includes("allowedHosts")));

  const good = validateConfigObject({
    $schema: "./pi-mcp.config.schema.json",
    cwd: "/workspace",
    bash: { shellPath: "/bin/bash", commandPrefix: "", exposeSessionEnvironment: true },
    http: { host: "0.0.0.0", port: 3000, allowedHosts: ["example.com"] },
  });
  assert.equal(good.valid, true, good.errors.join("; "));
  assert.equal(good.warnings.length, 0);
});
