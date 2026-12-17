---
name: pi-tools-mcp
description: Use when starting, configuring, or managing the pi-tools-mcp MCP server, pi-mcp.config.json, or its plugins.
---

# pi-tools-mcp

通过 `npx -y pi-tools-mcp` 启动并管理 `pi-tools-mcp` MCP 服务器。**Agent 执行时默认使用 `--http`（Streamable HTTP）模式启动**，仅在用户明确要求客户端配置时提供 `stdio` 配置。

## 获取 CLI 使用说明

不要凭记忆猜测参数、环境变量或配置结构，按需直接通过 CLI 获取最新说明：

```bash
npx -y pi-tools-mcp -h
npx -y pi-tools-mcp config schema
npx -y pi-tools-mcp config show [-c <path>]
npx -y pi-tools-mcp config validate [path]
npx -y pi-tools-mcp list [--cwd <workspace>]
```

## 默认启动（Streamable HTTP）

1. **前置**：使用 `npx -y`（避免交互确认阻塞），Node.js `>= 22.19.0`。如需自定义参数或鉴权，先通过 `-h` 确认。
2. **后台启动**（默认监听 `http://127.0.0.1:3000/mcp`，持续阻塞监听，请在后台运行）：

```bash
npx -y pi-tools-mcp --http --cwd <workspace>
```

3. **验证启动**（首次 `npx -y` 拉包耗时数秒）：

```bash
curl -sf http://127.0.0.1:3000/health
```

## Stdio 模式（仅用户明确说明时）

不要在交互式 shell 中直接运行不带 `--http` 的 `npx -y pi-tools-mcp`（会阻塞等待 stdin 输入）。仅在用户明确要求 `stdio` 客户端配置时提供：

```json
{
  "mcpServers": {
    "pi-tools": {
      "command": "npx",
      "args": ["-y", "pi-tools-mcp", "--stdio", "--cwd", "<workspace>"]
    }
  }
}
```
