/**
 * StateLeg MCP server — HTTP entrypoint.
 *
 * Serves the StateLeg tool surface (see `stateleg-tools.ts`) over the MCP
 * Streamable HTTP transport at `https://mcp.stategov.io/mcp`
 * so customers can point their own MCP clients at it (see
 * docs/stateleg-mcp-clients.md). Request handling lives in
 * `stateleg-mcp-handler.ts` and the process lifecycle — boot guard, listen,
 * signal handling, graceful shutdown — in `stateleg-mcp-server.ts`. This file
 * is only the call, so that lifecycle is something a test can drive twice.
 *
 * THE ENDPOINT IS AUTHENTICATED. Every POST must carry an issued credential on
 * `Authorization: Bearer` (AD-5/AD-13); it is checked against `mcp_credentials`
 * / `mcp_subscriptions` in Postgres before any MCP work happens. There is
 * no bypass flag and no default-allow path, so `DATABASE_URL` is REQUIRED — a
 * process that cannot reach the credential store must not start rather than
 * serve an open endpoint. `GET /health` and CORS preflight stay open.
 *
 * RESTARTS UNATTENDED. Durable state (credentials, subscriptions, usage, rate
 * windows) is in Postgres, never in this process, so a restart resumes rather
 * than resets; `GET /health` reports credential-store reachability and fails
 * once it has been unreachable past the grace window, so a service that is up
 * but useless gets restarted instead of looking green forever; and SIGTERM
 * drains rather than cuts. Proven by `__tests__/stateleg-mcp-restart.test.ts`.
 *
 * Stateless: a fresh McpServer + transport per request — no session state,
 * read-only. Tenant identity is resolved per request from `x-stateleg-me-token`
 * (an INTERNAL per-tenant concept, never a customer credential), so the same
 * binary serves a shared multi-tenant process or serverless without code
 * change. Env: DATABASE_URL (required), STATELEG_API_BASE /
 * STATELEG_MEDIA_API_BASE, STATELEG_MCP_PORT (default 8765), STATELEG_ME_TOKEN
 * (optional single-tenant fallback), MCP_HEALTH_DB_GRACE_MS (default 120s).
 */

import { McpBootError, startMcpServer } from './stateleg-mcp-server.js'

// Not top-level `await`: a rejected boot has to exit non-zero with a sentence,
// and an unhandled rejection at module scope prints a stack trace instead.
//
// The refusal-to-boot message is printed VERBATIM, with no wrapper prefix: it
// is the one line an operator reading a crash-looping deploy gets, and it
// already says what to set and where.
startMcpServer().catch((err: unknown) => {
  if (err instanceof McpBootError) console.error(err.message)
  else {
    console.error(
      '[stateleg-mcp] failed to start:',
      err instanceof Error ? err.message : String(err),
    )
  }
  process.exit(1)
})
