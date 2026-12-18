import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  CONFIG_JSON_SCHEMA,
  CONFIG_SCHEMA_URL,
  DEFAULT_SERVER_NAME,
  loadConfig,
  redactConfigForDisplay,
  validateConfigFile,
  validateConfigObject,
  writeDefaultConfigFile,
} from "./config.js";

test("CONFIG_JSON_SCHEMA describes all top-level and optional config keys", () => {
  assert.equal(CONFIG_JSON_SCHEMA.type, "object");
  assert.equal(CONFIG_JSON_SCHEMA.$id, CONFIG_SCHEMA_URL);
  assert.equal(CONFIG_JSON_SCHEMA.additionalProperties, false);
  const props = CONFIG_JSON_SCHEMA.properties;
  for (const key of [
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
  ]) {
    assert(key in props, `Missing schema property: ${key}`);
  }
  assert.equal(props.serverName.default, DEFAULT_SERVER_NAME);
  assert("enabled" in props.skills.properties);
  assert("includeDefaultPaths" in props.skills.properties);
  assert("includeProjectSkills" in props.skills.properties);
  assert("paths" in props.skills.properties);
  assert("maxDescriptionChars" in props.skills.properties);
  assert("maxSupportFiles" in props.skills.properties);
  assert("shellPath" in props.bash.properties);
  assert("commandPrefix" in props.bash.properties);
  assert("allowedHosts" in props.http.properties);
  assert("auth" in props.http.properties);
  assert("oauth" in props.http.properties.auth.properties);
  assert("bearerTokens" in props.http.properties.auth.properties);
  assert("apiKeys" in props.http.properties.auth.properties);
  assert("basic" in props.http.properties.auth.properties);
  assert.equal(props.modelContext.properties.contextWindow.default, 1_000_000);
  assert.equal(props.modelContext.properties.maxTokens.default, 65_536);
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
    assert.equal(parsed.serverName, DEFAULT_SERVER_NAME);
    assert.equal(parsed.pluginsDir, "~/.pi-tools-mcp/plugins");
    const modelContext = parsed.modelContext as Record<string, unknown>;
    assert.equal(modelContext.contextWindow, 1_000_000);
    assert.equal(modelContext.maxTokens, 65_536);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateConfigObject catches unknown keys, bad types, enums, and emits non-localhost warning", () => {
  const bad = validateConfigObject({
    unknownRoot: true,
    serverName: "bad\nname",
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
    skills: {
      enable: true, // typo
      maxDescriptionChars: 0,
      maxSupportFiles: -1,
      paths: [""],
    },
    http: {
      host: "0.0.0.0",
      port: 70000,
    },
  });
  assert.equal(bad.valid, false);
  assert(bad.errors.some((e) => e.includes("unknownRoot")));
  assert(bad.errors.some((e) => e.includes("serverName") && e.includes("control characters")));
  assert(bad.errors.some((e) => e.includes("modelContext.thinkingLevel")));
  assert(bad.errors.some((e) => e.includes("modelContext.contextWindow")));
  assert(bad.errors.some((e) => e.includes("modelContext.imageResize.jpegQuality")));
  assert(
    bad.errors.some((e) => e.includes("plugins.allowToolCallHook") && e.includes('did you mean "plugins.allowToolCallHooks"')),
    `Expected typo suggestion in: ${bad.errors.join("; ")}`,
  );
  assert(
    bad.errors.some((e) => e.includes("skills.enable") && e.includes('did you mean "skills.enabled"')),
    `Expected typo suggestion in: ${bad.errors.join("; ")}`,
  );
  assert(bad.errors.some((e) => e.includes("skills.maxDescriptionChars")));
  assert(bad.errors.some((e) => e.includes("skills.maxSupportFiles")));
  assert(bad.errors.some((e) => e.includes("skills.paths[0]")));
  assert(bad.errors.some((e) => e.includes("http.port")));
  assert(bad.warnings.some((w) => w.includes("allowedHosts")));

  const good = validateConfigObject({
    $schema: "./pi-mcp.config.schema.json",
    serverName: "custom-pi-mcp",
    cwd: "/workspace",
    bash: { shellPath: "/bin/bash", commandPrefix: "", exposeSessionEnvironment: true },
    skills: { enabled: true, includeDefaultPaths: true, includeProjectSkills: false, paths: ["./my-skills"], maxSupportFiles: 0 },
    http: { host: "0.0.0.0", port: 3000, allowedHosts: ["example.com"] },
  });
  assert.equal(good.valid, true, good.errors.join("; "));
  assert.equal(good.warnings.length, 0);
});

test("validateConfigObject validates http.auth multi-strategy settings and catches misconfigurations", () => {
  const badAuth = validateConfigObject({
    http: {
      host: "0.0.0.0",
      allowedHosts: ["mcp.example.com"],
      auth: {
        publicUrl: "ftp://invalid.example.com",
        unknownAuthField: true,
        oauth: {
          enabled: true,
          tokenEndpointPath: "/mcp",
          tokenTtlSeconds: 0,
          clients: [
            { clientId: "dup-client", clientSecret: "s1" },
            { clientId: "dup-client", clientSecret: "s2" },
            { clientId: "missing-secret" },
          ],
        },
        apiKeys: {
          header: "bad header:1",
          keys: [""],
        },
        basic: [
          { username: "bad:user", password: "p1" },
          { username: "alice", password: "p2" },
          { username: "alice", password: "p3" },
        ],
      },
    },
  });
  assert.equal(badAuth.valid, false);
  assert(badAuth.errors.some((e) => e.includes("http.auth.publicUrl")));
  assert(badAuth.errors.some((e) => e.includes("http.auth.unknownAuthField")));
  assert(badAuth.errors.some((e) => e.includes("tokenEndpointPath")));
  assert(badAuth.errors.some((e) => e.includes("tokenTtlSeconds")));
  assert(badAuth.errors.some((e) => e.includes("Duplicate clientId")));
  assert(badAuth.errors.some((e) => e.includes("Missing required key: http.auth.oauth.clients[2].clientSecret")));
  assert(badAuth.errors.some((e) => e.includes("http.auth.apiKeys.header")));
  assert(badAuth.errors.some((e) => e.includes("http.auth.apiKeys.keys[0]")));
  assert(badAuth.errors.some((e) => e.includes('must not contain ":"')));
  assert(badAuth.errors.some((e) => e.includes("Duplicate username")));
  assert(badAuth.warnings.some((w) => w.includes("HTTPS")));

  const goodAuth = validateConfigObject({
    http: {
      host: "0.0.0.0",
      allowedHosts: ["mcp.example.com"],
      auth: {
        publicUrl: "https://mcp.example.com",
        protectHealth: true,
        oauth: {
          enabled: true,
          tokenEndpointPath: "/oauth/token",
          tokenTtlSeconds: 1800,
          signingSecret: "${PI_MCP_OAUTH_SIGNING_SECRET}",
          clients: [{ clientId: "agent-1", clientSecret: "${PI_MCP_OAUTH_CLIENT_SECRET}", scopes: ["mcp:tools"] }],
        },
        bearerTokens: ["${PI_MCP_BEARER_TOKEN}"],
        apiKeys: {
          header: "X-API-Key",
          keys: ["${PI_MCP_API_KEY}"],
        },
        basic: [{ username: "service", password: "${PI_MCP_BASIC_PASSWORD}" }],
      },
    },
  });
  assert.equal(goodAuth.valid, true, goodAuth.errors.join("; "));
  assert.equal(goodAuth.warnings.length, 0);
});

test("loadConfig resolves auth env vars, expands secret placeholders, and redactConfigForDisplay masks secrets", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-tools-mcp-auth-cfg-"));
  const prevEnv: Record<string, string | undefined> = {};
  const setEnv = (key: string, value: string | undefined) => {
    if (!(key in prevEnv)) {
      prevEnv[key] = process.env[key];
    }
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  };

  try {
    const cfgPath = path.join(dir, "pi-mcp.config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        http: {
          auth: {
            oauth: {
              signingSecret: "${TEST_SIGNING_SECRET}",
              clients: [{ clientId: "cfg-client", clientSecret: "${TEST_CLIENT_SECRET}", scopes: ["read"] }],
            },
            bearerTokens: ["${TEST_CFG_BEARER}"],
          },
        },
      }),
      "utf-8",
    );

    // Missing placeholder env var throws clearly
    setEnv("TEST_SIGNING_SECRET", undefined);
    setEnv("TEST_CLIENT_SECRET", "cfg-secret-1");
    setEnv("TEST_CFG_BEARER", "cfg-bearer-1");
    assert.throws(() => loadConfig({ configPath: cfgPath }), /TEST_SIGNING_SECRET/);

    // With all env vars and direct env overrides
    setEnv("TEST_SIGNING_SECRET", "signing-secret-xyz-at-least-32-bytes");
    setEnv("PI_MCP_OAUTH_CLIENT_ID", "env-client");
    setEnv("PI_MCP_OAUTH_CLIENT_SECRET", "env-secret");
    setEnv("PI_MCP_OAUTH_SCOPES", "mcp:tools,extra");
    setEnv("PI_MCP_BEARER_TOKEN", "  env-bearer\n");
    setEnv("PI_MCP_API_KEY", " env-api-key ");
    setEnv("PI_MCP_API_KEY_HEADER", "X-Custom-Key");
    setEnv("PI_MCP_BASIC_USERNAME", "env-user");
    setEnv("PI_MCP_BASIC_PASSWORD", "env-pass");

    const loaded = loadConfig({ configPath: cfgPath });
    const auth = loaded.config.http.auth;
    assert(auth);
    assert.equal(auth.oauth.enabled, true);
    assert.equal(auth.oauth.signingSecret, "signing-secret-xyz-at-least-32-bytes");
    assert.equal(auth.oauth.clients.length, 2);
    assert.deepEqual(auth.oauth.clients[0], { clientId: "cfg-client", clientSecret: "cfg-secret-1", scopes: ["read"] });
    assert.deepEqual(auth.oauth.clients[1], {
      clientId: "env-client",
      clientSecret: "env-secret",
      scopes: ["mcp:tools", "extra"],
    });
    assert.deepEqual(auth.bearerTokens, ["cfg-bearer-1", "env-bearer"]);
    assert.deepEqual(auth.apiKeys, { header: "x-custom-key", keys: ["env-api-key"] });
    assert.deepEqual(auth.basic, [{ username: "env-user", password: "env-pass" }]);

    const redacted = redactConfigForDisplay(loaded.config);
    assert.equal(redacted.http.auth?.oauth.signingSecret, "***REDACTED***");
    assert.equal(redacted.http.auth?.oauth.clients[0].clientSecret, "***REDACTED***");
    assert.equal(redacted.http.auth?.oauth.clients[1].clientSecret, "***REDACTED***");
    assert.deepEqual(redacted.http.auth?.bearerTokens, ["***REDACTED***", "***REDACTED***"]);
    assert.deepEqual(redacted.http.auth?.apiKeys?.keys, ["***REDACTED***"]);
    assert.equal(redacted.http.auth?.basic[0].password, "***REDACTED***");

    // Half-set OAuth env vars should fail cleanly
    setEnv("PI_MCP_OAUTH_CLIENT_SECRET", undefined);
    assert.throws(() => loadConfig({ configPath: cfgPath }), /PI_MCP_OAUTH_CLIENT_ID and PI_MCP_OAUTH_CLIENT_SECRET/);

    // Reset env vars and verify loadConfig fails closed on malformed http.auth configs
    for (const key of [
      "PI_MCP_OAUTH_CLIENT_ID",
      "PI_MCP_OAUTH_CLIENT_SECRET",
      "PI_MCP_OAUTH_SCOPES",
      "PI_MCP_BEARER_TOKEN",
      "PI_MCP_API_KEY",
      "PI_MCP_API_KEY_HEADER",
      "PI_MCP_BASIC_USERNAME",
      "PI_MCP_BASIC_PASSWORD",
    ]) {
      setEnv(key, undefined);
    }

    const wrongTypePath = path.join(dir, "wrong-type.json");
    writeFileSync(wrongTypePath, JSON.stringify({ http: { auth: { bearerTokens: "not-an-array" } } }), "utf-8");
    assert.throws(() => loadConfig({ configPath: wrongTypePath }), /Invalid http\.auth configuration/);

    const typoKeyPath = path.join(dir, "typo-key.json");
    writeFileSync(typoKeyPath, JSON.stringify({ http: { auth: { bearerToken: ["abc"] } } }), "utf-8");
    assert.throws(() => loadConfig({ configPath: typoKeyPath }), /Unknown config key: http\.auth\.bearerToken/);

    const protectHealthNoMethodsPath = path.join(dir, "protect-health-only.json");
    writeFileSync(protectHealthNoMethodsPath, JSON.stringify({ http: { auth: { protectHealth: true } } }), "utf-8");
    assert.throws(() => loadConfig({ configPath: protectHealthNoMethodsPath }), /no authentication methods/);

    const emptyAuthPath = path.join(dir, "empty-auth.json");
    writeFileSync(emptyAuthPath, JSON.stringify({ http: { auth: {} } }), "utf-8");
    assert.throws(() => loadConfig({ configPath: emptyAuthPath }), /no authentication methods are active/);

    const explicitDisabledOAuthPath = path.join(dir, "disabled-oauth.json");
    writeFileSync(
      explicitDisabledOAuthPath,
      JSON.stringify({
        http: {
          auth: {
            oauth: {
              enabled: false,
              tokenEndpointPath: "/MCP/",
              signingSecret: "${UNSET_DISABLED_OAUTH_SIGNING}",
              clients: [{ clientId: "c1", clientSecret: "${UNSET_DISABLED_OAUTH_SECRET}" }],
            },
          },
        },
      }),
      "utf-8",
    );
    const loadedDisabled = loadConfig({ configPath: explicitDisabledOAuthPath });
    assert.equal(loadedDisabled.config.http.auth?.oauth.enabled, false);
    assert.equal(loadedDisabled.config.http.auth?.oauth.clients.length, 0);

    // Express-equivalent route collision (/MCP/ vs /mcp) should fail when OAuth is enabled
    const collisionCasePath = path.join(dir, "collision-case.json");
    writeFileSync(
      collisionCasePath,
      JSON.stringify({
        http: {
          path: "/mcp",
          auth: {
            oauth: {
              enabled: true,
              tokenEndpointPath: "/MCP/",
              clients: [{ clientId: "c1", clientSecret: "s1" }],
            },
          },
        },
      }),
      "utf-8",
    );
    assert.throws(() => loadConfig({ configPath: collisionCasePath }), /tokenEndpointPath.*conflicts/);

    setEnv("PI_MCP_API_KEY", "k1");
    setEnv("PI_MCP_API_KEY_HEADER", "bad header");
    assert.throws(() => loadConfig({ configPath: explicitDisabledOAuthPath }), /Invalid API key header name/);
    setEnv("PI_MCP_API_KEY", undefined);
    setEnv("PI_MCP_API_KEY_HEADER", undefined);

    // Scopes containing whitespace should be rejected
    const badScopePath = path.join(dir, "bad-scope.json");
    writeFileSync(
      badScopePath,
      JSON.stringify({
        http: { auth: { oauth: { clients: [{ clientId: "c1", clientSecret: "s1", scopes: ["read write"] }] } } },
      }),
      "utf-8",
    );
    assert.throws(() => loadConfig({ configPath: badScopePath }), /must not contain whitespace/);

    // Whitespace-only PI_MCP_OAUTH_CLIENT_ID should be rejected
    setEnv("PI_MCP_OAUTH_CLIENT_ID", "   ");
    setEnv("PI_MCP_OAUTH_CLIENT_SECRET", "env-secret");
    assert.throws(() => loadConfig({ configPath: explicitDisabledOAuthPath }), /Invalid PI_MCP_OAUTH_CLIENT_ID/);
    setEnv("PI_MCP_OAUTH_CLIENT_ID", undefined);
    setEnv("PI_MCP_OAUTH_CLIENT_SECRET", undefined);

    // Empty PI_MCP_HTTP_PUBLIC_URL should fall back to PI_MCP_OAUTH_PUBLIC_URL
    setEnv("PI_MCP_HTTP_PUBLIC_URL", "   ");
    setEnv("PI_MCP_OAUTH_PUBLIC_URL", "https://alias.example.com");
    setEnv("PI_MCP_BEARER_TOKEN", "b1");
    const loadedAlias = loadConfig({ configPath: explicitDisabledOAuthPath });
    assert.equal(loadedAlias.config.http.auth?.publicUrl, "https://alias.example.com");
    setEnv("PI_MCP_HTTP_PUBLIC_URL", undefined);
    setEnv("PI_MCP_OAUTH_PUBLIC_URL", undefined);
    setEnv("PI_MCP_BEARER_TOKEN", undefined);

    // Express route syntax / query strings / dot segments in tokenEndpointPath or publicUrl should be rejected
    for (const badTokenPath of ["/oauth/token?x=1", "/:x", "/*splat", "/oauth/../mcp", "/oauth/./token"]) {
      const badRes = validateConfigObject({
        http: { auth: { oauth: { tokenEndpointPath: badTokenPath, clients: [{ clientId: "c1", clientSecret: "s1" }] } } },
      });
      assert.equal(badRes.valid, false, `Expected ${badTokenPath} to be rejected`);
    }
    const badQueryPublicUrl = validateConfigObject({
      http: { auth: { publicUrl: "https://example.com/prefix?a=1", bearerTokens: ["t1"] } },
    });
    assert.equal(badQueryPublicUrl.valid, false);

    // Short signingSecret (< 32 bytes) should fail both validateConfigObject and loadConfig
    const shortSecretValidation = validateConfigObject({
      http: { auth: { oauth: { signingSecret: "short-secret", clients: [{ clientId: "c1", clientSecret: "s1" }] } } },
    });
    assert.equal(shortSecretValidation.valid, false);
    assert(shortSecretValidation.errors.some((e) => e.includes("32 bytes")));

    setEnv("TEST_SIGNING_SECRET", "too-short");
    assert.throws(() => loadConfig({ configPath: cfgPath }), /32 bytes/);
    setEnv("TEST_SIGNING_SECRET", undefined);

    // validateConfigObject parity with runtime fail-closed checks
    assert.equal(validateConfigObject({ http: { auth: { protectHealth: true } } }).valid, false);
    assert.equal(validateConfigObject({ http: { auth: { apiKeys: { keys: [] } } } }).valid, false);
    assert.equal(validateConfigObject({ http: { auth: { oauth: { enabled: true } } } }).valid, false);

    // Config placeholders using PI_MCP_OAUTH_CLIENT_SECRET / PI_MCP_BASIC_PASSWORD without ID/username env var must succeed
    const placeholderOnlyPath = path.join(dir, "placeholder-only.json");
    writeFileSync(
      placeholderOnlyPath,
      JSON.stringify({
        http: {
          auth: {
            oauth: {
              clients: [{ clientId: "my-client", clientSecret: "${PI_MCP_OAUTH_CLIENT_SECRET}", scopes: ["mcp:tools"] }],
            },
            basic: [{ username: "agent", password: "${PI_MCP_BASIC_PASSWORD}" }],
          },
        },
      }),
      "utf-8",
    );
    setEnv("PI_MCP_OAUTH_CLIENT_SECRET", "only-oauth-secret");
    setEnv("PI_MCP_BASIC_PASSWORD", "only-basic-pass");
    const loadedPlaceholderOnly = loadConfig({ configPath: placeholderOnlyPath });
    assert.deepEqual(loadedPlaceholderOnly.config.http.auth?.oauth.clients, [
      { clientId: "my-client", clientSecret: "only-oauth-secret", scopes: ["mcp:tools"] },
    ]);
    assert.deepEqual(loadedPlaceholderOnly.config.http.auth?.basic, [{ username: "agent", password: "only-basic-pass" }]);

    // Env override matching existing clientId preserves configured scopes when PI_MCP_OAUTH_SCOPES is unset
    setEnv("PI_MCP_OAUTH_CLIENT_ID", "my-client");
    setEnv("PI_MCP_OAUTH_CLIENT_SECRET", "overridden-secret");
    const loadedOverridePreserve = loadConfig({ configPath: placeholderOnlyPath });
    assert.deepEqual(loadedOverridePreserve.config.http.auth?.oauth.clients, [
      { clientId: "my-client", clientSecret: "overridden-secret", scopes: ["mcp:tools"] },
    ]);

    // Orphaned PI_MCP_OAUTH_CLIENT_SECRET without config placeholder or PI_MCP_OAUTH_CLIENT_ID still throws
    setEnv("PI_MCP_OAUTH_CLIENT_ID", undefined);
    setEnv("PI_MCP_BASIC_PASSWORD", undefined);
    assert.throws(() => loadConfig({ configPath: explicitDisabledOAuthPath }), /PI_MCP_OAUTH_CLIENT_ID and PI_MCP_OAUTH_CLIENT_SECRET/);

    // validateConfigObject also catches partial/whitespace OAuth & Basic env vars when bearerTokens is present
    setEnv("PI_MCP_OAUTH_CLIENT_SECRET", undefined);
    setEnv("PI_MCP_OAUTH_CLIENT_ID", "only-id-set");
    const partialEnvValidation = validateConfigObject({ http: { auth: { bearerTokens: ["ok"] } } });
    assert.equal(partialEnvValidation.valid, false);
    assert(partialEnvValidation.errors.some((e) => e.includes("PI_MCP_OAUTH_CLIENT_ID and PI_MCP_OAUTH_CLIENT_SECRET")));

    setEnv("PI_MCP_OAUTH_CLIENT_ID", "   ");
    setEnv("PI_MCP_OAUTH_CLIENT_SECRET", "s1");
    const blankEnvIdValidation = validateConfigObject({ http: { auth: { bearerTokens: ["ok"] } } });
    assert.equal(blankEnvIdValidation.valid, false);
    assert(blankEnvIdValidation.errors.some((e) => e.includes("Invalid PI_MCP_OAUTH_CLIENT_ID")));
    setEnv("PI_MCP_OAUTH_CLIENT_ID", undefined);
    setEnv("PI_MCP_OAUTH_CLIENT_SECRET", undefined);

    // Placeholder-only env secret passes validateConfigObject as well
    setEnv("PI_MCP_OAUTH_CLIENT_SECRET", "only-oauth-secret");
    setEnv("PI_MCP_BASIC_PASSWORD", "only-basic-pass");
    assert.equal(validateConfigFile(placeholderOnlyPath).valid, true);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadConfig resolves serverName from config, applies CLI override, and rejects invalid values", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-tools-mcp-name-cfg-"));
  try {
    const cfgPath = path.join(dir, "pi-mcp.config.json");
    writeFileSync(cfgPath, JSON.stringify({ serverName: "  configured-mcp  " }), "utf-8");

    const fromCfg = loadConfig({ configPath: cfgPath });
    assert.equal(fromCfg.config.serverName, "configured-mcp");

    const overridden = loadConfig({ configPath: cfgPath, serverName: "  cli-mcp  " });
    assert.equal(overridden.config.serverName, "cli-mcp");

    assert.throws(() => loadConfig({ configPath: cfgPath, serverName: "   " }), /non-empty string/);
    assert.throws(() => loadConfig({ configPath: cfgPath, serverName: "bad\r\nname" }), /control characters/);

    const badCfgPath = path.join(dir, "bad-name.json");
    writeFileSync(badCfgPath, JSON.stringify({ serverName: "" }), "utf-8");
    assert.throws(() => loadConfig({ configPath: badCfgPath }), /non-empty string/);
    assert.equal(validateConfigFile(badCfgPath).valid, false);

    const ctrlCfgPath = path.join(dir, "ctrl-name.json");
    writeFileSync(ctrlCfgPath, JSON.stringify({ serverName: "bad\nname" }), "utf-8");
    assert.throws(() => loadConfig({ configPath: ctrlCfgPath }), /control characters/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
