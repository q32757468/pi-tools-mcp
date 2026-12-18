# pi-tools-mcp

An MCP (Model Context Protocol) server providing Pi Agent's 8 built-in coding tools, Pi Agent Skills loader (`skill`), and compatible tool-plugin ecosystem in a lightweight, self-contained runtime (no heavy LLM SDK or TUI runtime dependencies).

## Features

- **9 Built-in Pi Tools** (all enabled by default):
  - `read`, `write`, `edit`, `bash`, `powershell`, `grep`, `find`, `ls`, `skill`
  - `skill` implements Pi's official Agent Skills (`SKILL.md`) discovery across `<cwd>/.pi/skills`, `<cwd>/.agents/skills` (walking ancestors up to git root), `~/.pi/agent/skills` (or `$PI_CODING_AGENT_DIR/skills`), `~/.agents/skills`, and configured `skills.paths` / `--skill` flags, embedding `<available_skills>` in the tool description and loading full instructions + supporting file lists on demand.
- **Config-Driven Model & Context Dependencies (`pi-mcp.config.json`)**:
  - Configurable `contextWindow`, `maxTokens`, `thinkingLevel`, `supportsImages`, `simulatedUsedTokens`, `imageResize` (`autoResize`, `maxWidth`, `maxHeight`, `maxBytes`, `jpegQuality`), `bash` (`shellPath`, `commandPrefix`, `exposeSessionEnvironment`), and `outputLimits` (`maxLines`, `maxBytes`).
- **Pi Community Tool Plugin Ecosystem**:
  - Isolated in a designated plugins directory (`pluginsDir`, default `~/.pi-tools-mcp/plugins`, so plugins persist across `npx` runs; this repo's local [`pi-mcp.config.json`](./pi-mcp.config.json) sets `./plugins` for local development).
  - Supports both modern `@earendil-works/pi-*` (`typebox`) and legacy `@mariozechner/pi-*` (`@sinclair/typebox`) community tool extensions via a lightweight `jiti` loader & compatibility aliases.
  - Preserves tool-relevant extension lifecycle (`session_start`, `session_shutdown`, `tool_call`, `tool_result`, `pi.exec`, `pi.events`, `ctx.executeTool`, and built-in tool overrides) while safely ignoring non-tool features (TUI renderers, commands, shortcuts, skills, prompts, providers).
  - Includes CLI subcommands (`install`, `remove`, `update`, `list`) to manage plugins inside `pluginsDir`.
- **Dual Transports**:
  - `stdio` (default)
  - Streamable HTTP (`--http`, supporting stateful `mcp-session-id` mode and `--stateless` mode, plus `GET /health`).
  - Optional **Multi-Strategy HTTP Authentication** (any enabled method can coexist): built-in OAuth 2.0 `client_credentials` (`client_id` + `client_secret` with `.well-known` discovery & JWT issuance), static Bearer tokens, API Key header (`x-api-key`), and HTTP Basic auth.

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

### HTTP Authentication (Optional, Multi-Strategy)

When running with `--http`, you can enable any combination of OAuth 2.0 `client_credentials` (`client_id` + `client_secret`), static Bearer tokens, API key headers, and HTTP Basic auth via `http.auth` in `pi-mcp.config.json` (with optional `${ENV_VAR}` placeholders) or environment variables:

```bash
PI_MCP_OAUTH_CLIENT_ID="my-client" \
PI_MCP_OAUTH_CLIENT_SECRET="my-secret" \
PI_MCP_OAUTH_SIGNING_SECRET="long-random-hmac-secret-at-least-32-bytes" \
PI_MCP_API_KEY="my-api-key" \
node dist/cli.js --http --port 3000
```

Or in `pi-mcp.config.json`:

```json
{
  "http": {
    "host": "127.0.0.1",
    "port": 3000,
    "path": "/mcp",
    "auth": {
      "publicUrl": "https://mcp.example.com",
      "oauth": {
        "clients": [
          {
            "clientId": "my-client",
            "clientSecret": "${PI_MCP_OAUTH_CLIENT_SECRET}",
            "scopes": ["mcp:tools"]
          }
        ],
        "signingSecret": "${PI_MCP_OAUTH_SIGNING_SECRET}",
        "tokenEndpointPath": "/oauth/token",
        "tokenTtlSeconds": 3600
      },
      "bearerTokens": ["${PI_MCP_BEARER_TOKEN}"],
      "apiKeys": {
        "header": "x-api-key",
        "keys": ["${PI_MCP_API_KEY}"]
      },
      "basic": [
        { "username": "agent", "password": "${PI_MCP_BASIC_PASSWORD}" }
      ]
    }
  }
}
```

When OAuth is enabled, the server exposes `GET /.well-known/oauth-protected-resource<path>`, `GET /.well-known/oauth-authorization-server`, and `POST /oauth/token` (`client_secret_basic` and `client_secret_post`, `grant_type=client_credentials`). In stateful mode, sessions are bound to the authenticated principal. For non-localhost deployments, terminate TLS at a reverse proxy and set `http.auth.publicUrl` to your `https://` URL plus `http.allowedHosts`.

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

See [`pi-mcp.config.json`](./pi-mcp.config.json) for a full example, or inspect/manage config via CLI:

```bash
# Generate default config (refuses to overwrite unless --force is passed)
npx -y pi-tools-mcp init-config
npx -y pi-tools-mcp init-config ~/.pi-tools-mcp/pi-mcp.config.json --force

# Inspect resolved config path & effective merged config (after env/CLI overrides)
npx -y pi-tools-mcp config path
npx -y pi-tools-mcp config show

# Print full JSON Schema (all fields, types, enums, defaults)
npx -y pi-tools-mcp config schema

# Validate a config file (catches unknown keys, bad types, out-of-range values)
npx -y pi-tools-mcp config validate ./pi-mcp.config.json
```

Lookup order: `--config` / `PI_MCP_CONFIG` → `./pi-mcp.config.json` → `~/.pi-tools-mcp/pi-mcp.config.json` → package defaults.

### Configuration Fields

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `$schema` | `string` | — | Optional JSON Schema reference for editors |
| `serverName` | `string` | `"pi-tools-mcp"` | MCP server name (`serverInfo.name`, `/health`, HTTP auth metadata); overridden by `--server-name` |
| `cwd` | `string` | `process.cwd()` | Overridden by `--cwd` / `PI_MCP_CWD` |
| `pluginsDir` | `string` | `~/.pi-tools-mcp/plugins` | Overridden by `--plugins-dir` / `PI_MCP_PLUGINS_DIR` |
| `modelContext.provider` | `string` | `"configured"` | Exposed via `ctx.model.provider` / `PI_PROVIDER` |
| `modelContext.modelId` | `string` | `"configured-default"` | Exposed via `ctx.model.id` / `PI_MODEL` |
| `modelContext.modelName` | `string` | `"Configured Model"` | Exposed via `ctx.model.name` |
| `modelContext.contextWindow` | `integer >= 1` | `1000000` | Exposed via `ctx.model.contextWindow` |
| `modelContext.maxTokens` | `integer >= 1` | `65536` | Exposed via `ctx.model.maxTokens` |
| `modelContext.thinkingLevel` | `enum` | `"medium"` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `modelContext.supportsImages` | `boolean` | `true` | Enables image input handling |
| `modelContext.simulatedUsedTokens` | `integer >= 0` | `0` | Reported by `ctx.getContextUsage()` |
| `modelContext.imageResize.autoResize` | `boolean` | `true` | Auto-resize oversized images |
| `modelContext.imageResize.maxWidth` | `integer >= 1` | `2000` | Max width in pixels |
| `modelContext.imageResize.maxHeight` | `integer >= 1` | `2000` | Max height in pixels |
| `modelContext.imageResize.maxBytes` | `integer >= 1` | `4718592` | Max base64 payload bytes (4.5 MiB) |
| `modelContext.imageResize.jpegQuality` | `integer (1-100)` | `80` | JPEG compression quality |
| `bash.shellPath` | `string` | auto-detect | Optional explicit shell path |
| `bash.commandPrefix` | `string` | — | Optional prefix prepended to bash commands |
| `bash.exposeSessionEnvironment` | `boolean` | `true` | Expose `PI_*` env vars inside bash/powershell |
| `outputLimits.maxLines` | `integer >= 1` | `2000` | Built-in tools also internally cap at `2000` lines |
| `outputLimits.maxBytes` | `integer >= 1` | `51200` | Built-in tools also internally cap at `50KB` |
| `plugins.allowToolCallHooks` | `boolean` | `true` | Run `tool_call` / `tool_result` hooks |
| `plugins.allowToolOverrides` | `boolean` | `true` | Allow plugins to override built-in tools |
| `plugins.includeInactiveExtensionTools` | `boolean` | `true` | Expose `defaultActive: false` tools |
| `plugins.additionalExtensionPaths` | `string[]` | `[]` | Extra extension paths beyond `pluginsDir` |
| `skills.enabled` | `boolean` | `true` | Enable the built-in `skill` tool |
| `skills.includeDefaultPaths` | `boolean` | `true` | Scan Pi's default project/user skill locations |
| `skills.includeProjectSkills` | `boolean` | `true` | Scan project-local `.pi/skills` & ancestor `.agents/skills` |
| `skills.paths` | `string[]` | `[]` | Additional skill directories or markdown files |
| `skills.maxDescriptionChars` | `integer >= 1` | `8000` | Max chars for `<available_skills>` embedded in `skill` tool description |
| `skills.maxSupportFiles` | `integer >= 0` | `50` | Max supporting files listed in `<skill_files>` (`0` disables) |
| `http.host` | `string` | `"127.0.0.1"` | Overridden by `--host` |
| `http.port` | `integer (1-65535)` | `3000` | Overridden by `--port` |
| `http.path` | `string` | `"/mcp"` | Overridden by `--path` |
| `http.stateless` | `boolean` | `false` | Overridden by `--stateless` |
| `http.allowedHosts` | `string[]` | — | Recommended when binding non-localhost interfaces |
| `http.auth.publicUrl` | `string` | — | Canonical public base URL (`http://` or `https://`) for OAuth metadata |
| `http.auth.protectHealth` | `boolean` | `false` | Require auth on `GET /health` (unauthenticated omits `tools` when auth active) |
| `http.auth.oauth.enabled` | `boolean` | `clients.length > 0` | Enable built-in OAuth 2.0 `client_credentials` server |
| `http.auth.oauth.tokenEndpointPath` | `string` | `"/oauth/token"` | Token endpoint path (`client_secret_basic` / `client_secret_post`) |
| `http.auth.oauth.tokenTtlSeconds` | `integer >= 1` | `3600` | Issued JWT access token lifetime in seconds |
| `http.auth.oauth.signingSecret` | `string` | random per-process | HMAC-SHA256 secret (`>= 32` bytes / 256 bits; supports `${ENV_VAR}` / `PI_MCP_OAUTH_SIGNING_SECRET`) |
| `http.auth.oauth.clients` | `array` | `[]` | `{ clientId, clientSecret, scopes? }` (or `PI_MCP_OAUTH_CLIENT_ID` / `_SECRET`) |
| `http.auth.bearerTokens` | `string[]` | `[]` | Static `Authorization: Bearer` tokens (or `PI_MCP_BEARER_TOKEN`) |
| `http.auth.apiKeys.header` | `string` | `"x-api-key"` | API key header name (or `PI_MCP_API_KEY_HEADER`) |
| `http.auth.apiKeys.keys` | `string[]` | `[]` | Static API keys (or `PI_MCP_API_KEY`) |
| `http.auth.basic` | `array` | `[]` | `{ username, password }` (or `PI_MCP_BASIC_USERNAME` / `_PASSWORD`) |

> **Note on `grep` & `find`**: When `rg` (ripgrep) or `fd` / `fdfind` is available on `PATH`, `grep` and `find` use it for maximum speed; otherwise they automatically fall back to pure Node traversal honoring `.gitignore` rules.
