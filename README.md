# pi-tools-mcp

An MCP (Model Context Protocol) server that wraps **Pi Agent** (`@earendil-works/pi-coding-agent`) built-in tools and community tool plugin ecosystem without re-implementing tool internals.

## Features

- **8 Built-in Pi Tools** (all enabled, matching Pi's native schemas):
  - `read`, `write`, `edit`, `bash`, `powershell`, `grep`, `find`, `ls`
- **Config-Driven Model & Context Dependencies (`pi-mcp.config.json`)**:
  - Configurable `contextWindow`, `maxTokens`, `thinkingLevel`, `supportsImages`, `simulatedUsedTokens`, `imageResize` (`autoResize`, `maxWidth`, `maxHeight`, `maxBytes`, `jpegQuality`), `bash` (`shellPath`, `commandPrefix`, `exposeSessionEnvironment`), and `outputLimits` (`maxLines`, `maxBytes`).
- **Pi Community Tool Plugin Ecosystem**:
  - Isolated in a designated plugins directory (`pluginsDir`, default `~/.pi-tools-mcp/plugins`, so plugins persist across `npx` runs; this repo's local [`pi-mcp.config.json`](./pi-mcp.config.json) sets `./plugins` for local development).
  - Supports both modern `@earendil-works/pi-*` (`typebox`) and legacy `@mariozechner/pi-*` (`@sinclair/typebox`) community extensions via Pi's `jiti` loader & module aliases.
  - Preserves tool-relevant extension lifecycle (`session_start`, `session_shutdown`, `tool_call`, `tool_result`, `pi.exec`, `ctx.executeTool`, and built-in tool overrides) while ignoring non-tool features (TUI renderers, commands, shortcuts, skills, prompts, providers).
  - Includes CLI subcommands (`install`, `remove`, `update`, `list`) to manage plugins inside `pluginsDir`.
- **Dual Transports**:
  - `stdio` (default)
  - Streamable HTTP (`--http`, supporting stateful `mcp-session-id` mode and `--stateless` mode, plus `GET /health`).

## Quick Start (`npx`)

Use `-y` so `npx` does not block stdio handshake on first install:

```bash
# stdio MCP server
npx -y pi-tools-mcp --cwd /path/to/workspace

# Streamable HTTP MCP server
npx -y pi-tools-mcp --http --port 3000 --cwd /path/to/workspace

# Manage community plugins (stored in ~/.pi-tools-mcp/plugins by default)
npx -y pi-tools-mcp install npm:@example/pi-tools
npx -y pi-tools-mcp list
```

### MCP Client Configuration Example (`stdio`)

```json
{
  "mcpServers": {
    "pi-tools": {
      "command": "npx",
      "args": ["-y", "pi-tools-mcp", "--cwd", "/path/to/workspace"]
    }
  }
}
```

## Build & Run from Source

```bash
npm install
npm run build
```

### Start via stdio (default)

```bash
node dist/cli.js --cwd /path/to/workspace
```

### Start via Streamable HTTP

```bash
node dist/cli.js --http --host 127.0.0.1 --port 3000 --path /mcp --cwd /path/to/workspace
```

Or stateless HTTP:

```bash
node dist/cli.js --http --stateless --port 3000
```

## Manage Community Tool Plugins

Plugins are stored under the configured `pluginsDir` (default `~/.pi-tools-mcp/plugins`; `./plugins` when using this repo's local [`pi-mcp.config.json`](./pi-mcp.config.json)):

```bash
# Install an npm Pi package into pluginsDir/npm and pluginsDir/settings.json
node dist/cli.js install npm:@example/pi-tools

# Install a git Pi package into pluginsDir/git and pluginsDir/settings.json
node dist/cli.js install git:github.com/example/pi-tools@v1

# Install a local extension file or directory into pluginsDir/extensions/
node dist/cli.js install ./my-tool.ts
node dist/cli.js install ./my-plugin-dir

# Link an external local extension without copying
node dist/cli.js install --link ./my-tool.ts

# List installed plugins and all exposed MCP tools
node dist/cli.js list

# Update npm/git plugins
node dist/cli.js update

# Remove a plugin
node dist/cli.js remove my-tool.ts
node dist/cli.js remove npm:@example/pi-tools
```

## Configuration (`pi-mcp.config.json`)

See [`pi-mcp.config.json`](./pi-mcp.config.json) for a full example (generate one via `npx -y pi-tools-mcp init-config`). Lookup order: `--config` / `PI_MCP_CONFIG` → `./pi-mcp.config.json` → `~/.pi-tools-mcp/pi-mcp.config.json` → package defaults. Key sections:

- `cwd`: Default workspace directory (overridden by `--cwd` or `PI_MCP_CWD`; defaults to process working directory when omitted).
- `pluginsDir`: Designated directory for installed community plugins (default `~/.pi-tools-mcp/plugins`; overridden by `--plugins-dir` or `PI_MCP_PLUGINS_DIR`).
- `modelContext`: Synthetic model/context metadata passed to `read` image processing, `bash` `PI_*` env vars, and extension `ctx.model` / `ctx.getContextUsage()`.
- `bash`: `shellPath`, `commandPrefix`, `exposeSessionEnvironment`.
- `outputLimits`: `maxLines` (default `2000`) and `maxBytes` (default `51200`). Note: Pi's built-in tools also internally cap at `2000` lines / `50KB`; setting smaller values applies an additional MCP-level truncation pass and applies to community tools as well.
- `plugins`: `allowToolCallHooks`, `allowToolOverrides`, `includeInactiveExtensionTools`, `additionalExtensionPaths`.
- `http`: `host`, `port`, `path`, `stateless`, `allowedHosts`.

> **Note on `grep` & `find`**: Pi's built-in `grep` and `find` require `ripgrep` (`rg`) and `fd`. If not on `PATH`, Pi attempts to download them on first use into `~/.pi/agent/bin` (unless `PI_OFFLINE=1`).
