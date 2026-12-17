import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createStatelegMcpHandler } from '../stateleg-mcp-handler.js'

describe('MCP HTTP security headers', () => {
  let server: ReturnType<typeof createServer> | null = null

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()))
      server = null
    }
  })

  it('sets HSTS, nosniff, X-Frame-Options, Referrer-Policy, and CSP on responses', async () => {
    server = createServer(createStatelegMcpHandler())
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const res = await fetch(`http://127.0.0.1:${port}/no-such-path`)
    expect(res.status).toBe(404)
    expect(res.headers.get('strict-transport-security')).toMatch(/^max-age=63072000/)
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    expect(res.headers.get('referrer-policy')).toBe('no-referrer')
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
  })
})
