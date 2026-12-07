/**
 * StateLeg MCP server — process lifecycle.
 *
 * Extracted from `stateleg-mcp.ts` for the same reason the handler was: an
 * entrypoint that binds a port on import is a module a test can only run once,
 * and story 1.7's whole claim is that this service comes back on its own. A
 * test has to be able to boot it, serve real traffic, stop it, and boot it
 * again against the same durable store. That is what this module makes
 * possible; `stateleg-mcp.ts` is now nothing but the call.
 *
 * It owns three things the old entrypoint did not:
 *
 *  - the BOOT GUARD: the process refuses to start without the store that
 *    authenticates requests in its mode, rather than serve an endpoint it
 *    cannot authenticate anyone against. `legacy` and `shadow` need
 *    `DATABASE_URL` (Postgres); `entitlements` needs `ENTITLEMENTS_API_URL`
 *    and `ENTITLEMENTS_SERVICE_TOKEN`.
 *  - a LISTEN-ERROR handler. `listen()` failing (EADDRINUSE, EACCES) emits an
 *    'error' event, and an unhandled one on a `Server` is a crash with a stack
 *    trace instead of a sentence. With `restartPolicyType: ALWAYS` the platform
 *    keeps retrying, so the operator-readable line is what makes the loop
 *    diagnosable rather than mysterious.
 *  - GRACEFUL SHUTDOWN on SIGTERM/SIGINT. Railway sends SIGTERM before every
 *    redeploy and restart; `tini` is PID 1 in the `Dockerfile`, so the signal
 *    genuinely reaches node. Without a handler the default action kills the
 *    process mid-request and leaves Postgres holding backends until its own
 *    timeout — the restart is "unattended" but not clean.
 */

import { createServer } from 'node:http'

import { closeDb } from '../server/db/client.js'
import { entitlementsMode, entitlementsServiceConfigured } from './entitlements-gate.js'
import { createStatelegMcpHandler, mcpPath, mcpPort } from './stateleg-mcp-handler.js'
import { SERVER_INFO } from './stateleg-tools.js'

import type { Server } from 'node:http'

/**
 * How long a graceful shutdown is allowed to take before the process leaves
 * anyway.
 *
 * A drain that never finishes is worse than a hard stop: the platform's own
 * kill timer fires, the container is SIGKILLed mid-drain, and the shutdown
 * bought nothing. Bounded well under Railway's grace period so OUR exit code is
 * the one that gets recorded.
 */
export const MCP_SHUTDOWN_TIMEOUT_MS = 10_000

export type StartMcpServerOptions = {
  /** Bind port. Defaults to `STATELEG_MCP_PORT`; pass 0 for an ephemeral one. */
  port?: number
  /** Route the MCP transport is served on. Defaults to `STATELEG_MCP_PATH`. */
  path?: string
  /**
   * Install SIGTERM/SIGINT handlers. On by default (that is the point), off in
   * a test: a suite that installed process-wide signal handlers would have the
   * runner's own Ctrl-C tear down the vitest process through this module.
   */
  handleSignals?: boolean
}

export type StartedMcpServer = {
  /** The port actually bound — the resolved one when 0 was requested. */
  port: number
  path: string
  server: Server
  /** Stop accepting, close the listener, drain the pool. Idempotent. */
  shutdown: () => Promise<void>
}

export const MCP_BOOT_GUARD_MESSAGE =
  '[stateleg-mcp] DATABASE_URL is not set. The MCP endpoint authenticates every ' +
  'request against mcp_credentials, so it refuses to start without the credential ' +
  'store rather than serve an unauthenticated endpoint. Set DATABASE_URL to the ' +
  'Postgres connection string (PostgreSQL connection string) and restart.'

export const MCP_ENTITLEMENTS_BOOT_GUARD_MESSAGE =
  '[stateleg-mcp] MCP_ENTITLEMENTS_MODE=entitlements but ENTITLEMENTS_API_URL or ' +
  'ENTITLEMENTS_SERVICE_TOKEN is not set. Every request authenticates against the ' +
  'entitlements service in this mode, so the process refuses to start without it.'

/** Thrown, not exited, so the ENTRYPOINT owns the exit code. A library function
 *  that calls `process.exit` takes the whole process down with it, which for a
 *  vitest worker means the run dies mid-file with no reported failure and no
 *  assertion output — a boot guard that is impossible to test is a boot guard
 *  nobody will keep. */
export class McpBootError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'McpBootError'
  }
}

/**
 * Refuse to boot without the credential store.
 *
 * `.trim()`: a variable set to whitespace is an unset variable that happens to
 * pass a truthiness check, and it must not buy the process a boot.
 */
function assertCredentialStoreConfigured(): void {
  if (entitlementsMode() === 'entitlements') {
    if (entitlementsServiceConfigured()) return
    throw new McpBootError(MCP_ENTITLEMENTS_BOOT_GUARD_MESSAGE)
  }
  if (process.env.DATABASE_URL?.trim()) return
  throw new McpBootError(MCP_BOOT_GUARD_MESSAGE)
}

/** Boot the service. Resolves once the listener is bound and serving. */
export async function startMcpServer(
  options: StartMcpServerOptions = {},
): Promise<StartedMcpServer> {
  assertCredentialStoreConfigured()

  const path = options.path ?? mcpPath()
  const requestedPort = options.port ?? mcpPort()
  const server = createServer(createStatelegMcpHandler({ path, port: requestedPort }))

  // Registered BEFORE listen(), or an immediate EADDRINUSE races the listener
  // and throws as an unhandled 'error' event before anything is watching.
  server.on('error', (err: NodeJS.ErrnoException) => {
    console.error(
      `[stateleg-mcp] server error on :${requestedPort}${path} (${err.code ?? 'unknown'}):`,
      err.message,
    )
  })

  await new Promise<void>((resolve, reject) => {
    const onListenError = (err: Error) => reject(err)
    server.once('error', onListenError)
    server.listen(requestedPort, () => {
      server.removeListener('error', onListenError)
      resolve()
    })
  })

  const address = server.address()
  const port = address && typeof address !== 'string' ? address.port : requestedPort

  console.error(
    `[stateleg-mcp] ${SERVER_INFO.name} v${SERVER_INFO.version} listening on :${port}${path} (authenticated)`,
  )

  let shuttingDown: Promise<void> | null = null

  const shutdown = (): Promise<void> => {
    // Idempotent: SIGINT following SIGTERM (or a test calling shutdown twice)
    // must join the drain in progress, not start a second one that races the
    // first `pool.end()` into an error.
    if (shuttingDown) return shuttingDown
    shuttingDown = (async () => {
      // Stop accepting first, so nothing new arrives while the pool is closing.
      const closed = new Promise<void>((resolve) => server.close(() => resolve()))
      // Keep-alive sockets hold `close()` open indefinitely — the connection is
      // idle but the server still counts it, so a client that merely visited
      // would stall every shutdown. In-flight requests are NOT dropped: only
      // idle connections are cut.
      server.closeIdleConnections()
      await closed
      await closeDb()
    })()
    return shuttingDown
  }

  if (options.handleSignals ?? true) {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      process.once(signal, () => {
        console.error(`[stateleg-mcp] ${signal} received — draining and shutting down.`)
        // The drain is bounded: if a socket or the pool refuses to settle, the
        // process leaves under its OWN exit code instead of waiting for the
        // platform's SIGKILL.
        const forced = setTimeout(() => {
          console.error(
            `[stateleg-mcp] shutdown exceeded ${MCP_SHUTDOWN_TIMEOUT_MS}ms — exiting anyway.`,
          )
          process.exit(0)
        }, MCP_SHUTDOWN_TIMEOUT_MS)
        // `unref` so a drain that finishes early is not held open by its own
        // timeout — otherwise every clean shutdown would still take the full
        // window.
        forced.unref()
        void shutdown().then(
          () => {
            clearTimeout(forced)
            process.exit(0)
          },
          (err: unknown) => {
            console.error(
              '[stateleg-mcp] shutdown error:',
              err instanceof Error ? err.message : String(err),
            )
            clearTimeout(forced)
            process.exit(0)
          },
        )
      })
    }
  }

  return { port, path, server, shutdown }
}
