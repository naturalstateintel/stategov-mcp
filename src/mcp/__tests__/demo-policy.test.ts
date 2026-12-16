import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { afterEach, expect, it, vi } from 'vitest'
import * as policy from '../demo-policy'
import * as gate from '../entitlements-gate'
import { contextFromRequest } from '../stateleg-mcp-handler'
import { registerStatelegTools, TOOL_DEFS } from '../stateleg-tools'

const principal = {
  clerkOrgId: 'org_sample', clerkUserId: 'user_sample', clerkInstance: 'clerk.example.org',
  credentialId: 'credential', tokenPrefix: 'fixture', subscriptionId: 'subscription',
  tenantId: null, tier: 'builder',
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const ids = { organization: hash(principal.clerkOrgId), member: hash(principal.clerkUserId) }
afterEach(() => { vi.restoreAllMocks() })

it('requires the exact member, organization and issuer, without a legacy tenant', () => {
  expect(policy.demoPolicy(principal, ids)).toBe('restricted')
  for (const mismatch of [
    { clerkOrgId: null }, { clerkUserId: null }, { clerkOrgId: 'org_other' },
    { clerkUserId: 'user_other' }, { clerkInstance: 'other' }, { tenantId: 'elsewhere' },
  ]) expect(policy.demoPolicy({ ...principal, ...mismatch }, ids)).toBe('deny')
  expect(policy.demoPolicy({ ...principal, clerkOrgId: 'org_a', clerkUserId: 'user_b' }, ids)).toBe('normal')
})

it('uses existing scope checks and the bounded rate window only for demo credentials', async () => {
  const req = { headers: { 'x-stateleg-me-token': 'ignored' } } as unknown as IncomingMessage
  const consume = vi.spyOn(gate, 'gateConsume').mockResolvedValue({ allowed: true })
  const check = vi.spyOn(policy, 'demoPolicy')
  for (const mode of ['normal', 'restricted'] as const) {
    check.mockReturnValue(mode)
    const ctx = contextFromRequest(req, principal)
    expect(ctx.tier).toBe('builder')
    await ctx.onCheckRateLimit!({ tool: 'get_bill', scope: 'commodity' })
    expect(consume.mock.calls.at(-1)?.[0].tier).toBe(mode === 'normal' ? 'builder' : 'free')
    if (mode === 'restricted') {
      expect(ctx.meToken).toBeUndefined()
      expect(ctx.onFeedback).toBeUndefined()
      expect(ctx.firmKey).toBe('org:org_sample')
    }
  }
  check.mockReturnValue('deny')
  expect(() => contextFromRequest(req, principal)).toThrow()
})

it('registers research and sample lists, never renders, messages, promotion or unknown writes', () => {
  const names: string[] = []
  const server = { registerTool: (name: string) => names.push(name) } as unknown as McpServer
  registerStatelegTools(server, { tier: 'builder', demo: true, onFeedback: async () => true })
  expect(names).toEqual(expect.arrayContaining([
    'get_bill', 'search_bills', 'get_bill_votes', 'list_upcoming_hearings', 'search_transcripts',
    'get_bill_version_diff', 'get_today_pulse', 'get_recent_changes', 'list_watch_lists',
  ]))
  expect(TOOL_DEFS.filter(t => t.writes && names.includes(t.name)).map(t => t.name).sort())
    .toEqual(['add_to_watch_list', 'create_watch_list', 'remove_from_watch_list'])
  expect(names.filter(n => /clip|whip|alert|feedback|publish|charge/.test(n))).toEqual([])
  expect(policy.demoAllows('get_bill', true)).toBe(false)
  expect(policy.demoAllows('future_tool')).toBe(false)
})
