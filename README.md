# StateGov MCP Server

**52-tool Model Context Protocol (MCP) server for state legislative intelligence over Streamable HTTP.**

Connect Claude, ChatGPT, Grok, Cursor, or any MCP-compatible agent to bills, amendments, roll-call votes, committee agendas, legislator profiles, campaign finance, and hearing transcripts.

Licensed under **GNU AGPLv3** ([LICENSE](LICENSE)) by [Natural State Intelligence](https://stategov.io).

---

## Quickstart

### Option 1: Docker Compose (Recommended)
```bash
cp .env.example .env
docker compose up --build
```

Health check:
```bash
curl http://localhost:8765/health
```

### Option 2: Local Development
```bash
cp .env.example .env
pnpm install
pnpm run build
DATABASE_URL=postgresql://... MCP_ENTITLEMENTS_MODE=legacy pnpm start
```

---

## Two ways to run it

### Self-hosted (this repo, AGPLv3)

Run the server yourself and point it at your own legislative data APIs. `MCP_ENTITLEMENTS_MODE=legacy` (the default) keeps everything local: API keys, usage and rate windows live in your own Postgres, and no Natural State Intelligence service is called.

| Variable | Default | Purpose |
|---|---|---|
| `MCP_ENTITLEMENTS_MODE` | `legacy` | `legacy` decides auth and limits in your Postgres |
| `DATABASE_URL` | required | Postgres for keys, usage and rate windows |
| `STATELEG_API_BASE`, `STATELEG_MEDIA_API_BASE` | localhost | Your legislative data and media APIs |
| `MCP_FREE_DAILY_CALL_CAP` | `250` | Daily call cap for keys without a paid tier; raise it for your own deployment |
| `MCP_SELF_HOSTED_UNLIMITED` | unset | `1` lifts the daily cap in `legacy` mode; ignored in every other mode |


Issue an API key for your assistant. The plaintext key prints once; only its hash is stored.

```bash
DATABASE_URL=postgresql://... pnpm issue-key --label "my laptop"
```
### Hosted (StateGov Pro and Enterprise)

Prefer zero infrastructure and live, all-day data? Connect your assistant to `https://mcp.stategov.io/mcp` with a StateGov Pro or Enterprise account. See [stategov.io](https://stategov.io) for plans, and [packages/](packages/) for Claude, ChatGPT and Grok setup kits.

---

## Verification & Tests

```bash
pnpm run typecheck
pnpm test
```

---

## License, Trademark & Security

- **License:** GNU AGPLv3 ([LICENSE](LICENSE)). All runtime dependencies (`@modelcontextprotocol/sdk`, `drizzle-orm`, `pg`, `zod`) are MIT or Apache-2.0.
- **Trademark:** See [TRADEMARK.md](TRADEMARK.md).
- **Contributing:** DCO sign-off (`git commit -s`) under [CLA.md](CLA.md) and [CONTRIBUTING.md](CONTRIBUTING.md).
- **Security:** See [SECURITY.md](SECURITY.md) or email `security@naturalstateintel.com`.
