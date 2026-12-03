# Costdropper MCP

Query public AI API rates and B2B SaaS pricing from [Costdropper](https://costdropper.com). This read-only stdio server needs Node.js 22+ and npm. No API key is required. The server fetches the [open pricing dataset](https://costdropper.com/open-data/) when first called and caches it in memory for one hour.

## Install

Use the versioned download on [Costdropper’s MCP page](https://costdropper.com/mcp/).

- **Claude Code** — `claude mcp add --transport stdio costdropper -- npx -y --allow-remote=root --package=https://costdropper.com/mcp/costdropper-mcp-1.0.0.tgz costdropper-mcp`
- **Codex** — `codex mcp add costdropper -- npx -y --allow-remote=root --package=https://costdropper.com/mcp/costdropper-mcp-1.0.0.tgz costdropper-mcp`
- **Cursor** — Add the configuration below to `~/.cursor/mcp.json` or the project’s `.cursor/mcp.json`.
- **Windsurf** — Open the raw MCP configuration from Cascade settings. Older installs use `~/.codeium/windsurf/mcp_config.json`.

Merge the `costdropper` entry into `mcpServers` if you already have other servers.

```json
{"mcpServers":{"costdropper":{"command":"npx","args":["-y","--allow-remote=root","--package=https://costdropper.com/mcp/costdropper-mcp-1.0.0.tgz","costdropper-mcp"]}}}
```

After npm registry publication, Claude Code can use `claude mcp add costdropper -- npx -y costdropper-mcp`. In Cursor or Windsurf, the corresponding registry arguments are `["-y","costdropper-mcp"]`.

The hosted commands scope npm’s remote tarball opt-in to the explicitly requested package.

## Tools

- `estimate_llm_cost` takes `model`, `monthly_input_tokens`, `monthly_output_tokens`, and `cache_hit_percent`. Set `input_tokens_per_request` to price uniform long prompts. Monthly totals alone give the reference-rate estimate and, where available, a separate estimate for long requests.
- `compare_saas_pricing` takes `tool_a` and `tool_b`, such as `make` and `zapier`. It returns both pricing records and their published comparison URL when available.
- `list_latest_pricing` accepts optional `vertical` of `all`, `ai`, or `saas` and includes the snapshot date and provider sources.
