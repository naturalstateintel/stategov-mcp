<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/banner-dark.webp">
    <source media="(prefers-color-scheme: light)" srcset="docs/images/banner-light.webp">
    <img alt="StateGov MCP: 52 legislative tools for AI assistants" src="docs/images/banner-light.webp" width="100%">
  </picture>
</p>

<p align="center">
  <a href="https://github.com/naturalstateintel/stategov-mcp/actions/workflows/oss-ci.yml"><img alt="CI" src="https://github.com/naturalstateintel/stategov-mcp/actions/workflows/oss-ci.yml/badge.svg"></a>
  <a href="https://github.com/naturalstateintel/stategov-mcp/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/naturalstateintel/stategov-mcp?style=flat-square&color=D9A23C"></a>
  <a href="LICENSE"><img alt="License: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-18181B?style=flat-square"></a>
  <img alt="52 MCP Tools" src="https://img.shields.io/badge/MCP%20tools-52-D9A23C?style=flat-square">
  <img alt="1,040 Tests" src="https://img.shields.io/badge/vitest-1%2C040%20passing-18181B?style=flat-square">
</p>

<p align="center">
  <a href="#quickstart"><b>Quickstart</b></a> ·
  <a href="#capabilities"><b>Capabilities</b></a> ·
  <a href="#architecture"><b>Architecture</b></a> ·
  <a href="#two-ways-to-run-it"><b>Self-Hosted vs Cloud</b></a> ·
  <a href="#ecosystem"><b>Ecosystem</b></a> ·
  <a href="https://stategov.io"><b>StateGov Cloud</b></a>
</p>

---

**StateGov MCP** is a 52-tool Model Context Protocol (MCP) server over Streamable HTTP that connects Claude, ChatGPT, Grok, Cursor, and custom AI agents to state bills, amendments, roll-call votes, committee agendas, legislator profiles, campaign finance disclosures, and timestamped hearing transcripts.

Licensed under **GNU AGPLv3** ([LICENSE](LICENSE)) by [Natural State Intelligence](https://github.com/naturalstateintel).

---

## Quickstart

### Docker Compose (Recommended)

```bash
git clone https://github.com/naturalstateintel/stategov-mcp.git
cd stategov-mcp
cp .env.example .env
docker compose up --build
```

Verify health:

```bash
curl http://localhost:8765/health
```

### Local Development

```bash
cp .env.example .env
pnpm install
pnpm run build
DATABASE_URL=postgresql://... MCP_ENTITLEMENTS_MODE=legacy pnpm start
```

---

## Capabilities

| Domain | What your AI assistant can query |
|---|---|
| **Bills & Amendments** | Full-text and semantic bill search, sponsor lists, version history, line-level amendment diffs, fiscal impacts, and provenance links |
| **Roll-Call Votes** | Chamber and committee roll calls, member voting records, party splits, and bill passage timelines |
| **Hearings & Transcripts** | Committee and floor agendas, speaker-attributed transcript search, exact timestamp deep links, and witness appearances |
| **Committees & Calendars** | Committee rosters, upcoming schedules, floor calendars, and interim committee activity |
| **Legislators & Money** | Legislator profiles, district metadata, committee assignments, and campaign finance lookups |
| **Watch Lists & Alerts** | Personal and team watch list management, follows, and legislative briefing context |

---

## Architecture

```mermaid
flowchart LR
  subgraph clients["MCP Clients"]
    AI["Claude · ChatGPT<br/>Grok · Cursor"]
  end

  subgraph server["stategov-mcp (Streamable HTTP :8765)"]
    AUTH["Key &amp; OAuth Auth<br/>Rate Windows"]
    TOOLS["52 Legislative<br/>MCP Tools"]
  end

  subgraph backends["Your Data Layer"]
    PG["PostgreSQL<br/>Keys &amp; Usage"]
    PLAT["stategov-platform<br/>Bills, Votes &amp; Search"]
    ASR["stategov-asr<br/>Hearing Transcripts"]
  end

  AI -- "POST /mcp" --> AUTH --> TOOLS
  AUTH --- PG
  TOOLS --> PLAT
  TOOLS --> ASR
```

---

## Two ways to run it

### Self-hosted (this repo, AGPLv3)

Run the server yourself and point it at your own legislative data APIs. `MCP_ENTITLEMENTS_MODE=legacy` (the default) keeps everything local: API keys, usage, and rate windows live in your own Postgres, and no Natural State Intelligence service is called.

| Variable | Default | Purpose |
|---|---|---|
| `MCP_ENTITLEMENTS_MODE` | `legacy` | `legacy` decides auth and limits in your Postgres |
| `DATABASE_URL` | required | Postgres for keys, usage, and rate windows |
| `STATELEG_API_BASE`, `STATELEG_MEDIA_API_BASE` | localhost | Your legislative data and media APIs |
| `MCP_FREE_DAILY_CALL_CAP` | `250` | Daily call cap for keys without a paid tier; raise it for your own deployment |
| `MCP_SELF_HOSTED_UNLIMITED` | unset | `1` lifts the daily cap in `legacy` mode; ignored in every other mode |


Issue an API key for your assistant. The plaintext key prints once; only its hash is stored.

```bash
DATABASE_URL=postgresql://... pnpm issue-key --label "my laptop"
```

### Hosted (StateGov Pro and Enterprise)

Prefer zero infrastructure and live, all-day Arkansas coverage? Connect your assistant to `https://mcp.stategov.io/mcp` with a StateGov Pro or Enterprise account. See [stategov.io](https://stategov.io) for plans, and [packages/](packages/) for Claude, ChatGPT, and Grok setup kits.

---

## Verification & Tests

```bash
pnpm run typecheck
pnpm run build
pnpm test
```

---

## Ecosystem

| Repository | Role |
|---|---|
| [**`stategov`**](https://github.com/naturalstateintel/stategov) | Zero-build legislative web app + Bring Your State adapters |
| **`stategov-mcp`** *(this repo)* | 52-tool Streamable HTTP MCP server for AI assistants |
| [**`stategov-asr`**](https://github.com/naturalstateintel/stategov-asr) | Local hearing transcription, diarization, and media API |
| [**`stategov-platform`**](https://github.com/naturalstateintel/stategov-platform) | FastAPI + PostgreSQL/pgvector workspace backend, scrapers, and Docket collectors |

---

## License, Trademark & Security

- **License:** GNU AGPLv3 ([LICENSE](LICENSE)). All runtime dependencies (`@modelcontextprotocol/sdk`, `drizzle-orm`, `pg`, `zod`) are MIT or Apache-2.0.
- **Trademark:** See [TRADEMARK.md](TRADEMARK.md).
- **Contributing:** DCO sign-off (`git commit -s`) under [CLA.md](CLA.md) and [CONTRIBUTING.md](CONTRIBUTING.md).
- **Security:** See [SECURITY.md](SECURITY.md) or email `security@naturalstateintel.com`.

<p align="center"><sub>Made in Arkansas by <a href="https://stategov.io">Natural State Intelligence</a>.</sub></p>
