/**
 * Shared helpers for the tests that boot the MCP entrypoint as a REAL process
 * (`stateleg-mcp-health.test.ts`, `stateleg-mcp-restart.test.ts`).
 *
 * Not a `.test.ts` file on purpose — vitest's include pattern only picks up
 * `*.test.*`, so this module is imported, never collected.
 */

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

import type { ChildProcess } from 'node:child_process'

/**
 * Boot the real MCP entrypoint as a child process.
 *
 * `node --import tsx/esm <entrypoint>`, not the `tsx` bin, on purpose: the tsx
 * launcher runs the program in a CHILD of itself and, when it is signalled,
 * reports its own `128 + signum` (143 for SIGTERM) regardless of what the
 * program did. That would make the graceful-shutdown test unable to tell a
 * clean exit from a killed one — the single fact it exists to establish.
 */
export function spawnMcpEntrypoint(env: NodeJS.ProcessEnv): ChildProcess {
  const entrypoint = fileURLToPath(new URL('../stateleg-mcp.ts', import.meta.url))
  const child = spawn(process.execPath, ['--import', 'tsx/esm', entrypoint], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  // A spawn failure (tsx unresolvable, ENOENT) emits 'error' on the child, and
  // an unlistened 'error' throws OUTSIDE the test — the run dies pointing at
  // the event loop instead of at the cause. Whatever was waiting on the child
  // still fails, now with the real reason attached.
  child.on('error', (err) => {
    console.error('[mcp-process-harness] spawn failed:', err.message)
  })
  return child
}

/**
 * Cut a child loose: stop reading it, then make sure it is dead.
 *
 * Two failure modes this closes. A child that outlives a failed assertion holds
 * the port and keeps the vitest run alive; and a child whose pipes stop being
 * read blocks on a full 64KB buffer the moment it logs enough, which turns a
 * clean assertion failure into a timeout.
 */
export function abandonChild(child: ChildProcess): void {
  child.stdout?.resume()
  child.stderr?.resume()
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
}

/**
 * A port nothing is listening on.
 *
 * Bind 0, read what the kernel handed out, release it. Racy in theory (another
 * process could take it in the gap) and completely reliable in practice on a
 * test machine — and the alternative, a hardcoded port, collides with the
 * concurrent agents this repo runs all the time.
 *
 * A FIXED port is what the restart test needs: booting twice on the same one is
 * how it proves the first listener actually released it.
 */
export async function freePort(): Promise<number> {
  const probe = createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
  const address = probe.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  const { port } = address
  await new Promise<void>((resolve, reject) =>
    probe.close((err) => (err ? reject(err) : resolve())),
  )
  return port
}

/**
 * Resolve once the child has announced its listener, reject if it dies first.
 *
 * Watching the boot line rather than polling `/health` on purpose: `/health`
 * answers 200 while the store is unreachable (that is the whole design), so
 * polling it would also "succeed" against a stale listener from a previous boot.
 * The announcement carries the port, so it cannot be satisfied by the wrong
 * process.
 *
 * Rejecting on early exit is what turns a crashed boot into a readable failure
 * instead of a bare timeout.
 */
export function waitForListening(
  child: ChildProcess,
  port: number,
  timeoutMs = 30_000,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let output = ''
    const finish = (err?: Error) => {
      clearTimeout(timer)
      child.stderr?.off('data', onData)
      child.stdout?.off('data', onData)
      child.off('exit', onExit)
      // Keep the pipes DRAINING after we stop listening. A child that logs more
      // than the 64KB pipe buffer with nobody reading blocks on its own stderr,
      // which looks exactly like a hung shutdown.
      child.stdout?.resume()
      child.stderr?.resume()
      if (err) reject(err)
      else resolve()
    }
    const onData = (chunk: Buffer) => {
      output += chunk.toString()
      if (output.includes(`listening on :${port}`)) finish()
    }
    const onExit = (code: number | null, signal: string | null) => {
      finish(
        new Error(
          `mcp entrypoint exited before listening (code=${code}, signal=${signal}):\n${output}`,
        ),
      )
    }
    const timer = setTimeout(() => {
      finish(new Error(`mcp entrypoint did not listen on :${port} within ${timeoutMs}ms:\n${output}`))
    }, timeoutMs)
    child.stderr?.on('data', onData)
    child.stdout?.on('data', onData)
    child.on('exit', onExit)
  })
}

/** Resolve with the child's exit code, or reject if it outlives the window. */
export function waitForExit(child: ChildProcess, timeoutMs = 30_000): Promise<number | null> {
  return new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`mcp entrypoint did not exit within ${timeoutMs}ms`))
    }, timeoutMs)
    child.once('exit', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}
