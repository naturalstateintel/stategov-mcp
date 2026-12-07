# Distribution packages

Kits for putting the StateGov MCP server (`https://mcp.stategov.io/mcp`) in front of customers on
other AI platforms. Nothing here is part of the server build or the Docker image. The playbook that
ties them together is `docs/ecosystem/distribution-playbooks.md`.

| Path | What it is |
|---|---|
| `claude/directory-listing.md` | Paste-ready Claude Connectors Directory listing and reviewer script |
| `claude/desktop-apps/` | Three Claude Desktop "Install as app" specs, each with a standalone HTML reference mockup |
| `chatgpt/plugin/` | OpenAI plugin package (Agent Plugins format): `plugin.json`, `mcp.json`, four skills, placeholder icons |
| `chatgpt/build-zip.sh` | Validates the package and writes `chatgpt/dist/stategov-chatgpt-plugin.zip` (gitignored) |
| `chatgpt/listing.md` | Storefront copy, review test cases, upload checklist |
| `grok/connector-setup.md` | grok.com custom connector and Business/Enterprise rollout |
| `grok/bot/` | Zero-dependency xAI remote MCP bot with four read-only public personas |

Checks:

```bash
bash packages/chatgpt/build-zip.sh
node packages/grok/bot/stategov-grok-bot.mjs --dry-run --persona bill-explainer --query "Status of HB1001"
```
