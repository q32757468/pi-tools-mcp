#!/usr/bin/env node
import path from "node:path";
import {
  CONFIG_JSON_SCHEMA,
  loadConfig,
  PACKAGE_VERSION,
  redactConfigForDisplay,
  resolveConfigFilePath,
  resolveMaybeRelative,
  validateConfigFile,
  writeDefaultConfigFile,
} from "./config.js";
import { runStdioServer, startHttpServer } from "./mcp-server.js";
import { PluginManager } from "./plugin-manager.js";
import { PiToolRuntime } from "./runtime.js";
import { resolvePath } from "./utils/path-utils.js";

interface ParsedArgs {
  command: string;
  positionals: string[];
  configPath?: string;
  serverName?: string;
  cwd?: string;
  pluginsDir?: string;
  skillPaths: string[];
  http: boolean;
  stdio: boolean;
  httpHost?: string;
  httpPort?: number;
  httpPath?: string;
  stateless?: boolean;
  link: boolean;
  skipDeps: boolean;
  force: boolean;
  help: boolean;
  version: boolean;
}

const KNOWN_COMMANDS = new Set(["serve", "install", "remove", "update", "list", "init-config", "config"]);

function printHelp(): void {
  const helpText = `pi-tools-mcp — MCP server exposing Pi Agent's built-in tools & community tool plugins

Usage:
  pi-tools-mcp [serve] [options]          Start MCP server (default: stdio; use --http for HTTP server)
  pi-tools-mcp install <source> [opts]    Install a community plugin into pluginsDir
  pi-tools-mcp remove <name|source>       Remove an installed plugin from pluginsDir
  pi-tools-mcp update [source]            Update installed npm/git plugins
  pi-tools-mcp list [options]             List installed plugins, exposed MCP tools, and discovered skills
  pi-tools-mcp init-config [path]         Write default pi-mcp.config.json (default: ./pi-mcp.config.json)
  pi-tools-mcp config show [options]      Print resolved config path and effective merged JSON config
  pi-tools-mcp config path [options]      Print the resolved config file path (or none)
  pi-tools-mcp config schema              Print full JSON Schema for pi-mcp.config.json
  pi-tools-mcp config validate [path]     Validate a config file (unknown keys, types, ranges)

Common / Server Options:
  -c, --config <path>       Path to config JSON (or set PI_MCP_CONFIG; also for list/config)
      --server-name <name>  MCP server name exposed to clients (default: pi-tools-mcp)
      --cwd <path>          Working directory for tools (or set PI_MCP_CWD; also for list/config show)
      --plugins-dir <path>  Plugins directory (default: ~/.pi-tools-mcp/plugins, or PI_MCP_PLUGINS_DIR)
      --skill <path>        Additional skill file or directory (repeatable; also for list)
      --http                Run Streamable HTTP transport instead of stdio
      --stdio               Run stdio transport (default; blocks waiting for JSON-RPC on stdin)
      --host <host>         HTTP bind hostname (default: 127.0.0.1)
      --port <port>         HTTP port (default: 3000)
      --path <path>         HTTP MCP endpoint path (default: /mcp; health endpoint is always /health)
      --stateless           Enable stateless Streamable HTTP mode
  -h, --help                Show help
  -v, --version             Show version

Init Config Options:
      --force               Overwrite existing config file

Config Lookup Order:
  --config / PI_MCP_CONFIG -> ./pi-mcp.config.json (shell cwd, not --cwd) -> ~/.pi-tools-mcp/pi-mcp.config.json -> defaults

HTTP Notes (when running --http):
  Health endpoint           GET /health (fixed path regardless of --path; gated only if http.auth.protectHealth=true)

HTTP Auth Env Vars (when running --http; multiple methods can coexist):
  PI_MCP_OAUTH_CLIENT_ID / PI_MCP_OAUTH_CLIENT_SECRET   Enable OAuth client_credentials grant
  PI_MCP_OAUTH_SIGNING_SECRET / PI_MCP_OAUTH_SCOPES     Optional JWT HMAC secret and default scopes
  PI_MCP_HTTP_PUBLIC_URL (or PI_MCP_OAUTH_PUBLIC_URL)    Canonical public base URL (e.g. https://mcp.example.com)
  PI_MCP_BEARER_TOKEN                                   Static Authorization: Bearer <token>
  PI_MCP_API_KEY / PI_MCP_API_KEY_HEADER                Static API key (default header: x-api-key)
  PI_MCP_BASIC_USERNAME / PI_MCP_BASIC_PASSWORD         HTTP Basic authentication credentials

Install Options:
      --link                Link external local path in settings.json instead of copying
      --skip-deps           Skip running npm install for copied local plugin dirs

Plugin Sources:
  npm:@scope/pi-plugin[@version]
  git:github.com/user/repo[@ref]
  https://github.com/user/repo
  ./local-tool.ts | ./local-plugin-dir
`;
  process.stdout.write(helpText);
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const result: ParsedArgs = {
    command: "serve",
    positionals: [],
    skillPaths: [],
    http: false,
    stdio: false,
    link: false,
    skipDeps: false,
    force: false,
    help: false,
    version: false,
  };

  let commandAssigned = false;

  const takeValue = (index: number, flag: string): { value: string; nextIndex: number } => {
    const val = argv[index + 1];
    if (!val || !val.trim() || val.startsWith("-")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { value: val.trim(), nextIndex: index + 1 };
  };

  const takeInlineValue = (arg: string, flag: string): string => {
    const value = arg.slice(flag.length + 1).trim();
    if (!value) {
      throw new Error(`Missing value for ${flag}`);
    }
    return value;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      result.help = true;
    } else if (arg === "-v" || arg === "--version") {
      result.version = true;
    } else if (arg === "-c" || arg === "--config") {
      const taken = takeValue(i, arg);
      result.configPath = taken.value;
      i = taken.nextIndex;
    } else if (arg.startsWith("--config=")) {
      result.configPath = takeInlineValue(arg, "--config");
    } else if (arg === "--server-name") {
      const taken = takeValue(i, arg);
      result.serverName = taken.value;
      i = taken.nextIndex;
    } else if (arg.startsWith("--server-name=")) {
      result.serverName = takeInlineValue(arg, "--server-name");
    } else if (arg === "--cwd") {
      const taken = takeValue(i, arg);
      result.cwd = taken.value;
      i = taken.nextIndex;
    } else if (arg.startsWith("--cwd=")) {
      result.cwd = takeInlineValue(arg, "--cwd");
    } else if (arg === "--plugins-dir") {
      const taken = takeValue(i, arg);
      result.pluginsDir = taken.value;
      i = taken.nextIndex;
    } else if (arg.startsWith("--plugins-dir=")) {
      result.pluginsDir = takeInlineValue(arg, "--plugins-dir");
    } else if (arg === "--skill") {
      const taken = takeValue(i, arg);
      result.skillPaths.push(resolvePath(taken.value, process.cwd(), { trim: true }));
      i = taken.nextIndex;
    } else if (arg.startsWith("--skill=")) {
      result.skillPaths.push(resolvePath(takeInlineValue(arg, "--skill"), process.cwd(), { trim: true }));
    } else if (arg === "--http") {
      result.http = true;
    } else if (arg === "--stdio") {
      result.stdio = true;
    } else if (arg === "--host") {
      const taken = takeValue(i, arg);
      result.httpHost = taken.value;
      i = taken.nextIndex;
    } else if (arg.startsWith("--host=")) {
      result.httpHost = arg.slice("--host=".length);
    } else if (arg === "--port") {
      const taken = takeValue(i, arg);
      const parsed = Number(taken.value);
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
        throw new Error(`Invalid port: ${taken.value}`);
      }
      result.httpPort = parsed;
      i = taken.nextIndex;
    } else if (arg.startsWith("--port=")) {
      const raw = arg.slice("--port=".length);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 65535) {
        throw new Error(`Invalid port: ${raw}`);
      }
      result.httpPort = parsed;
    } else if (arg === "--path") {
      const taken = takeValue(i, arg);
      result.httpPath = taken.value;
      i = taken.nextIndex;
    } else if (arg.startsWith("--path=")) {
      result.httpPath = arg.slice("--path=".length);
    } else if (arg === "--stateless") {
      result.stateless = true;
    } else if (arg === "--link") {
      result.link = true;
    } else if (arg === "--skip-deps") {
      result.skipDeps = true;
    } else if (arg === "--force") {
      result.force = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!commandAssigned && KNOWN_COMMANDS.has(arg)) {
      result.command = arg;
      commandAssigned = true;
    } else {
      result.positionals.push(arg);
    }
  }

  return result;
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));

  if (args.help) {
    printHelp();
    return;
  }

  if (args.version) {
    process.stdout.write(`${PACKAGE_VERSION}\n`);
    return;
  }

  if (args.command === "init-config") {
    const targetPath = args.positionals[0]
      ? resolveMaybeRelative(args.positionals[0], process.cwd())
      : path.resolve(process.cwd(), "pi-mcp.config.json");
    writeDefaultConfigFile(targetPath, { force: args.force });
    process.stdout.write(`Wrote config file: ${targetPath}\n`);
    return;
  }

  if (args.command === "config") {
    const subcommand = args.positionals[0] ?? "show";
    if (subcommand === "schema") {
      process.stdout.write(`${JSON.stringify(CONFIG_JSON_SCHEMA, null, 2)}\n`);
      return;
    }
    if (subcommand === "path") {
      const resolved = resolveConfigFilePath(args.configPath);
      process.stdout.write(`${resolved ?? "(none — using built-in defaults)"}\n`);
      return;
    }
    if (subcommand === "show") {
      const loaded = loadConfig({
        configPath: args.configPath,
        serverName: args.serverName,
        cwd: args.cwd,
        pluginsDir: args.pluginsDir,
        httpHost: args.httpHost,
        httpPort: args.httpPort,
        httpPath: args.httpPath,
        stateless: args.stateless,
      });
      process.stdout.write(
        `${JSON.stringify({ configPath: loaded.configPath ?? null, config: redactConfigForDisplay(loaded.config) }, null, 2)}\n`,
      );
      return;
    }
    if (subcommand === "validate") {
      const target = args.positionals[1] ?? resolveConfigFilePath(args.configPath);
      if (!target) {
        process.stdout.write("No config file found (using built-in defaults).\n");
        return;
      }
      const result = validateConfigFile(target);
      for (const warning of result.warnings) {
        process.stderr.write(`Warning: ${warning}\n`);
      }
      if (!result.valid) {
        for (const err of result.errors) {
          process.stderr.write(`Error: ${err}\n`);
        }
        process.exit(1);
      }
      process.stdout.write(`Config is valid: ${result.configPath}\n`);
      return;
    }
    throw new Error(`Unknown config subcommand: ${subcommand} (expected show, path, schema, or validate)`);
  }

  const { config } = loadConfig({
    configPath: args.configPath,
    serverName: args.serverName,
    cwd: args.cwd,
    pluginsDir: args.pluginsDir,
    httpHost: args.httpHost,
    httpPort: args.httpPort,
    httpPath: args.httpPath,
    stateless: args.stateless,
  });

  if (args.command === "install") {
    const source = args.positionals[0];
    if (!source) {
      throw new Error("Usage: pi-tools-mcp install <source>");
    }
    const pm = new PluginManager(config.cwd, config.pluginsDir);
    const installed = await pm.install(source, { link: args.link, skipDeps: args.skipDeps });
    process.stdout.write(
      `Installed plugin (${installed.kind}): ${installed.source}${installed.installedPath ? ` -> ${installed.installedPath}` : ""}\n`,
    );
    return;
  }

  if (args.command === "remove") {
    const target = args.positionals[0];
    if (!target) {
      throw new Error("Usage: pi-tools-mcp remove <name|source>");
    }
    const pm = new PluginManager(config.cwd, config.pluginsDir);
    const removed = await pm.remove(target);
    if (!removed) {
      throw new Error(`Plugin not found in ${config.pluginsDir}: ${target}`);
    }
    process.stdout.write(`Removed plugin: ${target}\n`);
    return;
  }

  if (args.command === "update") {
    const pm = new PluginManager(config.cwd, config.pluginsDir);
    await pm.update(args.positionals[0]);
    process.stdout.write("Plugin update complete.\n");
    return;
  }

  if (args.command === "list") {
    const pm = new PluginManager(config.cwd, config.pluginsDir);
    const listing = pm.list();
    const runtime = new PiToolRuntime(config, { cliSkillPaths: args.skillPaths });
    await runtime.initialize();
    const tools = runtime.listToolSummary();
    const skills = runtime.getLoadedSkills();
    const diagnostics = runtime.getDiagnostics();
    await runtime.dispose();

    process.stdout.write(`Plugins directory: ${listing.pluginsDir}\n`);
    process.stdout.write(`Workspace cwd:     ${config.cwd}\n\n`);

    process.stdout.write("Configured packages (settings.json):\n");
    if (listing.packages.length === 0) {
      process.stdout.write("  (none)\n");
    } else {
      for (const pkg of listing.packages) {
        process.stdout.write(`  - ${pkg.source}${pkg.installedPath ? ` (${pkg.installedPath})` : " (not installed)"}\n`);
      }
    }

    process.stdout.write("\nLocal extensions (pluginsDir/extensions):\n");
    if (listing.localExtensions.length === 0) {
      process.stdout.write("  (none)\n");
    } else {
      for (const ext of listing.localExtensions) {
        process.stdout.write(`  - ${ext.name} [${ext.kind}] (${ext.path})\n`);
      }
    }

    process.stdout.write("\nExposed MCP tools:\n");
    for (const tool of tools) {
      process.stdout.write(`  - ${tool.name} [${tool.isBuiltin ? "builtin" : `plugin:${tool.source}`}]\n`);
    }

    process.stdout.write("\nDiscovered skills:\n");
    if (!config.skills.enabled) {
      process.stdout.write("  (disabled by config)\n");
    } else if (skills.length === 0) {
      process.stdout.write("  (none)\n");
    } else {
      for (const skill of skills) {
        const scopeLabel = skill.sourceInfo.scope ?? "path";
        const hiddenTag = skill.disableModelInvocation ? ", hidden-from-model" : "";
        process.stdout.write(`  - ${skill.name} [${scopeLabel}${hiddenTag}] (${skill.filePath})\n`);
      }
    }
    if (diagnostics.skillDiagnostics.length > 0) {
      process.stdout.write("\nSkill diagnostics:\n");
      for (const diag of diagnostics.skillDiagnostics) {
        process.stdout.write(`  - [${diag.type}] ${diag.path}: ${diag.message}\n`);
      }
    }
    return;
  }

  // "serve"
  if (args.http && args.stdio) {
    throw new Error("Cannot combine --http and --stdio");
  }

  const runtime = new PiToolRuntime(config, { cliSkillPaths: args.skillPaths });
  await runtime.initialize();

  if (args.http) {
    const running = await startHttpServer(runtime, config.http);
    const authSummary = running.authMethods.length > 0 ? running.authMethods.join(",") : "none";
    console.error(
      `[pi-tools-mcp] HTTP server listening at ${running.url} (serverName=${config.serverName}, mode=${config.http.stateless ? "stateless" : "stateful"}, auth=${authSummary}, cwd=${config.cwd}, pluginsDir=${config.pluginsDir})`,
    );

    const shutdown = async () => {
      await running.close().catch(() => {});
      await runtime.dispose().catch(() => {});
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
    return;
  }

  if (process.stdin.isTTY) {
    console.error(
      "[pi-tools-mcp] Running in stdio mode and waiting for MCP JSON-RPC on stdin (use --http for HTTP server, or -h for help).",
    );
  }
  await runStdioServer(runtime);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[pi-tools-mcp] Error: ${message}`);
  process.exit(1);
});
