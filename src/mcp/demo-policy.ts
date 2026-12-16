import { createHash } from 'node:crypto'
import type { McpPrincipal } from '../server/mcp-commerce/authenticate.js'

// Non-secret SHA-256 fingerprints of the isolated sample workspace and its
// sole member. Pin these in the release so a missing env var cannot silently
// enable unrestricted access. This is a restriction, never an access grant.
const sample = {
  organization: '48f8e8aa1e4348660435deff02fa29b3a506418e8531124e046508d932e8e5f9',
  member: 'e9353866e7f60741a3c5c4e0e90898fee425802c1888038e153678e0ea77febd',
}

function fingerprint(id: string | null): string {
  return id ? createHash('sha256').update(id).digest('hex') : ''
}

export function demoPolicy(p: McpPrincipal, ids = sample): 'normal' | 'restricted' | 'deny' {
  const org = fingerprint(p.clerkOrgId) === ids.organization
  const user = fingerprint(p.clerkUserId) === ids.member
  if (!org && !user) return 'normal'
  return org && user && p.clerkInstance === 'clerk.example.org' && !p.tenantId ? 'restricted' : 'deny'
}

// Only existing public evidence and the sample member's own watch lists.
// Explicit names keep newly added operations out until reviewed.
const research = new Set([
  'search_bills', 'get_bill', 'get_bill_votes', 'get_bill_version_diff',
  'resolve_legislator', 'get_legislator_sponsored_bills', 'get_legislator_votes',
  'get_legislator_quotes', 'list_upcoming_hearings', 'get_hearing_agenda',
  'list_recent_hearings', 'get_hearing_transcript', 'search_transcripts',
  'resolve_committee', 'get_committee_agenda_changes', 'get_committee_members',
  'get_watchlist_amendments', 'get_watched_agenda', 'get_bill_statutory_context',
  'get_recent_changes', 'get_today_pulse', 'what_happened_for_me', 'list_watch_lists',
])
const listChanges = new Set(['create_watch_list', 'add_to_watch_list', 'remove_from_watch_list'])

export function demoAllows(name: string, writes?: boolean): boolean {
  return listChanges.has(name) || (!writes && research.has(name))
}
