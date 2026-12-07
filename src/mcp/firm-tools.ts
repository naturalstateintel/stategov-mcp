/**
 * The firm workspace and The Square, from chat (server 3.2.0).
 *
 *   - The Whip: list the firm's counts, read one, start one, record a position,
 *     add a team note, assign a legislator to a teammate.
 *   - The Clip: find moments, find one member's moments, list and read the
 *     person's own clips, make a clip from a hearing moment.
 *   - The Square: search and read local government agendas, minutes and roll
 *     call votes.
 *
 * Whip and Clip tools act in whip-api and clip-api AS THE PERSON whose
 * credential is calling, through each API's service path
 * (`src/server/stategov-firm-apis.ts`). The org and user come only from the
 * server-resolved principal (`ctx.clerkOrgId`, `ctx.clerkUserId`), never from a
 * tool argument, so one firm's credential can never name another firm. A key
 * with no org (the older hand-issued keys among them) gets no firm data. A key
 * tied to a firm but not to a person can read but not write.
 *
 * Square records are public local government records read from the substrate's
 * public endpoints, so they need no firm.
 *
 * These defs join `TOOL_DEFS` in `stateleg-tools.ts` and pass the same load-time
 * scope and provenance gates as every other tool.
 */
import { randomUUID } from 'node:crypto'

import { z } from 'zod'

import { FirmApiError, firmFetch, type FirmActor } from '../server/stategov-firm-apis'
import {
  getBody,
  getItem,
  getMeeting,
  getPlace,
  listPlaces,
  searchLocal,
  type SquareSource,
} from '../server/stategov-square'
import {
  cited,
  citedTranscript,
  preferUrl,
  substratePath,
  unavailable,
  type McpLocator,
  type McpProvenanceEntry,
} from './provenance'
import type { StatelegToolContext, ToolDef } from './stateleg-tools'

/* ── Identity ─────────────────────────────────────────────────────────────── */

export const NO_FIRM_MESSAGE =
  'This key is not linked to a firm, so it has no firm data (whip counts, clips). ' +
  'A firm member can create a personal key in Connect AI in The Whip, The Clip or The Floor.'

/** Tal's wording (2026-10-29), verbatim apart from the capital and full stop. */
export const WRITE_NEEDS_PERSON_MESSAGE =
  'This key can read but not change firm data; create a personal key in Connect AI.'

const CLIP_NEEDS_PERSON_MESSAGE =
  'Clips belong to the person who made them, and this key is tied to a firm but not to a person. ' +
  'Create a personal key in Connect AI to see and make your clips.'

/** The firm the credential belongs to. No org means no firm data at all. */
function firmActor(ctx: StatelegToolContext | undefined): FirmActor {
  const orgId = ctx?.clerkOrgId?.trim()
  if (!orgId) throw new Error(NO_FIRM_MESSAGE)
  const userId = ctx?.clerkUserId?.trim() || null
  return { orgId, userId }
}

/** The person the credential belongs to. Every write needs one. */
function personActor(ctx: StatelegToolContext | undefined, message = WRITE_NEEDS_PERSON_MESSAGE): FirmActor & { userId: string } {
  const actor = firmActor(ctx)
  if (!actor.userId) throw new Error(message)
  return { orgId: actor.orgId, userId: actor.userId }
}

/* ── Small helpers ────────────────────────────────────────────────────────── */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const intRange = (min: number, max: number, about: string) =>
  z.number().int().min(min).max(max).optional().describe(about)

const uuidArg = (about: string) => z.string().regex(UUID, 'a UUID').describe(about)

function norm(s: string | null | undefined): string {
  return (s ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9@.\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Strip a leading title a person might type ("Rep.", "Senator"). */
function stripTitle(s: string): string {
  return s.replace(/^(rep|representative|sen|senator|justice|jp|mayor|alderman|alderwoman|councilmember|director|dr|mr|mrs|ms)\.?\s+/, '')
}

/* ── The Whip ─────────────────────────────────────────────────────────────── */

type Position = 'yes' | 'maybe' | 'no' | 'not_asked'

interface WhipLegislator {
  id: string
  full_name: string | null
  chamber: string | null
  party: string | null
  district: string | null
}

interface WhipTally {
  yes: number
  maybe: number
  no: number
  not_asked: number
  need: number
  roster_size: number
  short: number
  has_votes: boolean
}

interface WhipTracker {
  id: string
  jurisdiction: string
  session_code: string
  bill_substrate_id: string
  bill_number: string
  bill_title: string | null
  bill_nickname: string | null
  kind: 'committee' | 'floor'
  chamber: 'H' | 'S'
  committee_name: string | null
  threshold_kind: string
  tally: WhipTally
  created_by: string
  updated_at: string
  last_change_at: string | null
  archived_at: string | null
}

interface WhipRosterEntry {
  legislator_id: string
  legislator: WhipLegislator | null
  position: Position
  set_by: string | null
  set_at: string | null
  assigned_user_id: string | null
  last_note: { author_name: string; body: string; created_at: string } | null
  note_count: number
}

interface WhipNote {
  id: string
  legislator_id: string
  legislator: WhipLegislator | null
  tracker_id: string | null
  bill_number: string | null
  author_user_id: string
  author_name: string
  body: string
  created_at: string
  edited_at: string | null
}

interface WhipTeamMember {
  user_id: string
  name: string
  email: string
  role: string
  is_you: boolean
}

const POSITIONS = ['yes', 'maybe', 'no', 'not_asked'] as const

function chamberName(c: string | null | undefined): string | null {
  return c === 'H' ? 'House' : c === 'S' ? 'Senate' : null
}

function countOut(t: WhipTracker) {
  return {
    count_id: t.id,
    bill: t.bill_number,
    bill_title: t.bill_title,
    nickname: t.bill_nickname,
    session_code: t.session_code,
    kind: t.kind,
    chamber: chamberName(t.chamber),
    committee: t.committee_name,
    threshold: t.threshold_kind,
    tally: {
      yes: t.tally.yes,
      maybe: t.tally.maybe,
      no: t.tally.no,
      not_asked: t.tally.not_asked,
      need: t.tally.need,
      roster_size: t.tally.roster_size,
      short_by: t.tally.short,
    },
    last_change_at: t.last_change_at,
    archived: t.archived_at !== null,
  }
}

function countCite(id: string): McpProvenanceEntry {
  return cited(id, 'whip_count', substratePath('whip', `/v1/trackers/${encodeURIComponent(id)}`))
}

function billCite(t: Pick<WhipTracker, 'bill_number' | 'session_code' | 'jurisdiction'>): McpProvenanceEntry {
  const qs = new URLSearchParams({ session_code: t.session_code, jurisdiction: t.jurisdiction })
  return cited(
    `${t.jurisdiction}:${t.session_code}:${t.bill_number}`,
    'bill',
    substratePath('platform', `/api/bills/${encodeURIComponent(t.bill_number)}?${qs.toString()}`),
  )
}

function noteCite(n: Pick<WhipNote, 'id' | 'legislator_id'>): McpProvenanceEntry {
  return cited(n.id, 'whip_note', substratePath('whip', `/v1/notes?legislator_id=${encodeURIComponent(n.legislator_id)}`))
}

/** Names for user ids, for a readable roster. A failed lookup leaves names null. */
async function teamDirectory(actor: FirmActor, signal?: AbortSignal): Promise<Array<WhipTeamMember>> {
  try {
    const res = await firmFetch<{ members: Array<WhipTeamMember> }>('whip', actor, '/v1/team', { signal })
    return res.members ?? []
  } catch {
    return []
  }
}

async function getCount(actor: FirmActor, countId: string, signal?: AbortSignal) {
  return firmFetch<{ tracker: WhipTracker; roster: Array<WhipRosterEntry>; substrate_ok: boolean }>(
    'whip',
    actor,
    `/v1/trackers/${encodeURIComponent(countId)}`,
    { signal },
  )
}

/**
 * Find one roster member from what a person typed: the legislator id, the
 * full name, or a last name that only one member on this count has.
 */
export function resolveRosterMember(roster: ReadonlyArray<WhipRosterEntry>, typed: string): WhipRosterEntry {
  const raw = typed.trim()
  const byId = roster.find((r) => r.legislator_id === raw)
  if (byId) return byId
  const want = stripTitle(norm(raw))
  if (!want) throw new Error('Name the legislator (full name, last name, or id).')
  const named = roster.filter((r) => r.legislator?.full_name)
  const exact = named.filter((r) => norm(r.legislator!.full_name) === want)
  if (exact.length === 1) return exact[0]
  const last = named.filter((r) => norm(r.legislator!.full_name).split(' ').pop() === want)
  if (last.length === 1) return last[0]
  const part = named.filter((r) => norm(r.legislator!.full_name).includes(want))
  if (part.length === 1) return part[0]
  const candidates = (exact.length > 1 ? exact : last.length > 1 ? last : part).map(
    (r) => `${r.legislator!.full_name} (${r.legislator_id})`,
  )
  if (candidates.length > 1) {
    throw new Error(`More than one legislator on this count matches "${raw}": ${candidates.join('; ')}. Use the id.`)
  }
  throw new Error(`No legislator on this count's roster matches "${raw}". Read the count to see its roster.`)
}

const UNASSIGN = new Set(['nobody', 'no one', 'none', 'unassign', 'unassigned', 'clear'])

/**
 * Find one teammate from what a person typed: email, first name, or the part
 * of an email before the @. Null means "assign to nobody".
 */
export function resolveTeammate(members: ReadonlyArray<WhipTeamMember>, typed: string): WhipTeamMember | null {
  const want = norm(typed)
  if (UNASSIGN.has(want)) return null
  if (want === 'me' || want === 'myself') {
    const me = members.find((m) => m.is_you)
    if (me) return me
  }
  const tests: Array<(m: WhipTeamMember) => boolean> = [
    (m) => m.user_id === typed.trim(),
    (m) => norm(m.email) === want,
    (m) => norm(m.name) === want,
    (m) => norm(m.email.split('@')[0]) === want,
    (m) => norm(m.name).startsWith(want) || norm(m.email).startsWith(want),
  ]
  for (const test of tests) {
    const hits = members.filter(test)
    if (hits.length === 1) return hits[0]
    if (hits.length > 1) {
      throw new Error(
        `More than one teammate matches "${typed.trim()}": ${hits.map((m) => `${m.name} <${m.email}>`).join('; ')}. Use the email.`,
      )
    }
  }
  throw new Error(`No one on this firm's team matches "${typed.trim()}". Teammates: ${members.map((m) => `${m.name} <${m.email}>`).join('; ') || 'none listed'}.`)
}

function rosterOut(r: WhipRosterEntry, names: ReadonlyMap<string, string>) {
  return {
    legislator_id: r.legislator_id,
    name: r.legislator?.full_name ?? null,
    party: r.legislator?.party ?? null,
    district: r.legislator?.district ?? null,
    position: r.position,
    set_by: r.set_by ? (names.get(r.set_by) ?? r.set_by) : null,
    set_at: r.set_at,
    assigned_to: r.assigned_user_id ? (names.get(r.assigned_user_id) ?? r.assigned_user_id) : null,
    note_count: r.note_count,
    last_note: r.last_note,
  }
}

function noteOut(n: WhipNote) {
  return {
    note_id: n.id,
    legislator_id: n.legislator_id,
    legislator: n.legislator?.full_name ?? null,
    bill: n.bill_number,
    author: n.author_name,
    body: n.body,
    created_at: n.created_at,
    edited_at: n.edited_at,
  }
}

/** What whip-api's new-count refusals mean to the person. */
const COUNT_400: Record<string, string> = {
  bill_not_found: 'That bill is not in that session.',
  committee_not_in_session: 'That committee has no roster for that session. Check the session, or start a floor count.',
  roster_unavailable: 'That committee has no member list yet, so a count cannot be started from chat. Start it in The Whip.',
}

/** Find one committee from what a person typed: its exact name, else the only name containing it. */
export function resolveCommittee<T extends { name: string }>(committees: ReadonlyArray<T>, typed: string): T {
  const want = norm(typed)
  const exact = committees.filter((c) => norm(c.name) === want)
  if (exact.length === 1) return exact[0]
  const part = committees.filter((c) => norm(c.name).includes(want))
  if (part.length === 1) return part[0]
  if (part.length > 1) throw new Error(`More than one committee matches "${typed.trim()}": ${part.map((c) => c.name).join('; ')}.`)
  throw new Error(`No committee matches "${typed.trim()}" in that chamber and session.`)
}

const WRITE_WARNING =
  'THIS CHANGES YOUR FIRM\'S SHARED DATA in The Whip: everyone on the team sees it, and it is recorded under ' +
  'your name with the time, the same as an edit in the app. Only call it when the person has asked for this ' +
  'exact change; confirm the count and the legislator with them first if there is any doubt.'

const whipTools: Array<ToolDef> = [
  {
    name: 'whip_list_counts',
    scope: 'firm',
    title: 'List your firm\'s whip counts',
    description:
      'Your firm\'s whip counts in The Whip: one per bill and chamber or committee, with the tally ' +
      '(yes, maybe, no, not asked, how many are needed and how short the count is). Only this ' +
      'credential\'s firm is ever read. Use `count_id` with whip_get_count to see the roster. ' +
      'Archived counts are left out unless include_archived is true.',
    inputSchema: {
      include_archived: z.boolean().optional().describe('Include archived counts (default false)'),
      bill: z.string().max(40).optional().describe('Keep only counts on this bill number or nickname, e.g. "HB1001"'),
    },
    run: async (a, signal, ctx) => {
      const actor = firmActor(ctx)
      const qs = a.include_archived === true ? '?include_archived=1' : ''
      const res = await firmFetch<{ trackers: Array<WhipTracker>; substrate_ok: boolean }>('whip', actor, `/v1/trackers${qs}`, { signal })
      const want = norm(a.bill as string | undefined).replace(/\s+/g, '')
      const trackers = (res.trackers ?? []).filter(
        (t) => !want || norm(t.bill_number).replace(/\s+/g, '') === want || norm(t.bill_nickname).replace(/\s+/g, '').includes(want),
      )
      return {
        counts: trackers.map(countOut),
        // Bill titles come from the substrate; when it was unreachable they are null, not missing bills.
        bill_titles_available: res.substrate_ok,
        _cite: trackers.map((t) => ({ id: t.id, bill_number: t.bill_number, session_code: t.session_code, jurisdiction: t.jurisdiction })),
      }
    },
    provenance: (data) => {
      const cites = (data as { _cite?: Array<{ id: string; bill_number: string; session_code: string; jurisdiction: string }> })._cite ?? []
      return cites.flatMap((t) => [countCite(t.id), billCite(t)])
    },
  },
  {
    name: 'whip_get_count',
    scope: 'firm',
    title: 'Read one whip count',
    description:
      'One of your firm\'s whip counts: the bill, the tally, and every legislator on the roster with ' +
      'their position, who last set it and when, who on the team is assigned to them, and their latest ' +
      'note; plus the count\'s most recent team notes. Get count_id from whip_list_counts.',
    inputSchema: {
      count_id: uuidArg('The count id from whip_list_counts'),
      notes_limit: intRange(0, 50, 'How many recent team notes to include (default 10)'),
    },
    run: async (a, signal, ctx) => {
      const actor = firmActor(ctx)
      const countId = a.count_id as string
      const notesLimit = (a.notes_limit as number | undefined) ?? 10
      const [count, team, notes] = await Promise.all([
        getCount(actor, countId, signal),
        teamDirectory(actor, signal),
        notesLimit > 0
          ? firmFetch<{ notes: Array<WhipNote> }>('whip', actor, `/v1/notes?tracker_id=${encodeURIComponent(countId)}&limit=${notesLimit}`, { signal })
          : Promise.resolve({ notes: [] as Array<WhipNote> }),
      ])
      const names = new Map(team.map((m) => [m.user_id, m.name]))
      const roster = [...count.roster]
        .sort((x, y) => (x.legislator?.full_name ?? '').localeCompare(y.legislator?.full_name ?? ''))
        .map((r) => rosterOut(r, names))
      return {
        count: countOut(count.tracker),
        roster,
        recent_notes: (notes.notes ?? []).map(noteOut),
        names_available: count.substrate_ok,
        _cite: {
          tracker: { id: count.tracker.id, bill_number: count.tracker.bill_number, session_code: count.tracker.session_code, jurisdiction: count.tracker.jurisdiction },
          notes: (notes.notes ?? []).map((n) => ({ id: n.id, legislator_id: n.legislator_id })),
        },
      }
    },
    provenance: (data) => {
      const c = (data as { _cite?: { tracker: { id: string; bill_number: string; session_code: string; jurisdiction: string }; notes: Array<{ id: string; legislator_id: string }> } })._cite
      if (!c) return []
      return [countCite(c.tracker.id), billCite(c.tracker), ...c.notes.map(noteCite)]
    },
  },
  {
    name: 'whip_create_count',
    scope: 'firm',
    writes: true,
    title: 'Start a new whip count',
    description:
      'THIS CREATES A COUNT IN YOUR FIRM\'S SHARED DATA in The Whip: everyone on the team sees it, and it is ' +
      'recorded under your name, the same as starting one in the app. Only call it when the person asked for ' +
      'this exact count. Starts a count on one bill in one session: a floor count holds the whole chamber, a ' +
      'committee count holds that committee\'s members. A count that already exists is returned, not repeated. ' +
      'Needs a personal key.',
    inputSchema: {
      bill: z.string().min(2).max(20).describe('The bill number, e.g. "HB1001"'),
      session_code: z.string().regex(/^[A-Za-z0-9_-]{1,20}$/, 'a session code').describe('The bill\'s session, e.g. "2027R"'),
      kind: z.enum(['floor', 'committee']).describe('A floor count or a committee count'),
      chamber: z.enum(['House', 'Senate']).describe('The chamber voting'),
      committee: z.string().min(2).max(200).optional().describe('The committee name. Required for a committee count; not allowed for a floor count.'),
      threshold: z
        .enum(['simple_majority', 'two_thirds', 'three_fourths'])
        .optional()
        .describe('The votes needed to pass (default simple_majority)'),
    },
    run: async (a, signal, ctx) => {
      const actor = personActor(ctx)
      const sessionCode = a.session_code as string
      const billNumber = (a.bill as string).replace(/\s+/g, '').toUpperCase()
      const chamber = a.chamber === 'House' ? 'H' : 'S'
      if (a.kind === 'committee' && !a.committee) throw new Error('Name the committee for a committee count.')
      if (a.kind === 'floor' && a.committee) throw new Error('A floor count has no committee. Drop the committee, or make it a committee count.')

      const qs = new URLSearchParams({ q: billNumber, session_code: sessionCode })
      const found = await firmFetch<{ bills: Array<{ id: string; bill_id: string; title: string }> }>('whip', actor, `/v1/bills?${qs.toString()}`, { signal })
      const bill = (found.bills ?? []).find((b) => b.bill_id.replace(/\s+/g, '').toUpperCase() === billNumber)
      if (!bill) throw new Error(`${billNumber} is not in session ${sessionCode}.`)

      let committee: { id: string; name: string } | null = null
      if (a.kind === 'committee') {
        const list = await firmFetch<{ committees: Array<{ id: string; name: string }>; substrate_ok: boolean }>(
          'whip',
          actor,
          `/v1/committees?${new URLSearchParams({ chamber, session_code: sessionCode }).toString()}`,
          { signal },
        )
        if (!list.substrate_ok) throw new Error('The committee list is not available right now; try again shortly.')
        committee = resolveCommittee(list.committees ?? [], a.committee as string)
      }

      try {
        const res = await firmFetch<{ tracker: WhipTracker; roster: Array<WhipRosterEntry> }>('whip', actor, '/v1/trackers', {
          method: 'POST',
          signal,
          body: {
            session_code: sessionCode,
            bill_substrate_id: bill.id,
            bill_number: billNumber,
            kind: a.kind,
            chamber,
            threshold_kind: a.threshold ?? 'simple_majority',
            committee_substrate_id: committee?.id,
            committee_name: committee?.name,
          },
        })
        return { created: true, count: countOut(res.tracker), roster_size: res.roster.length, _cite: res.tracker }
      } catch (err) {
        if (err instanceof FirmApiError && err.status === 409 && err.code === 'tracker_exists') {
          const existing = await getCount(actor, err.body?.tracker_id as string, signal)
          return {
            created: false,
            message: 'Your firm already has this count, so nothing was changed.',
            count: countOut(existing.tracker),
            roster_size: existing.roster.length,
            _cite: existing.tracker,
          }
        }
        if (err instanceof FirmApiError && err.status === 400 && err.code && COUNT_400[err.code]) throw new Error(COUNT_400[err.code])
        throw err
      }
    },
    provenance: (data) => {
      const t = (data as { _cite?: WhipTracker })._cite
      return t ? [countCite(t.id), billCite(t)] : []
    },
  },
  {
    name: 'whip_record_position',
    scope: 'firm',
    writes: true,
    title: 'Record a legislator\'s position on a whip count',
    description:
      `${WRITE_WARNING} Sets one legislator's position on one of your firm's whip counts to yes, maybe, ` +
      'no, or not_asked, and returns the new tally. The legislator may be named by id, full name, or a ' +
      'last name unique on that count\'s roster. Needs a personal key; a firm-only key can read but not write.',
    inputSchema: {
      count_id: uuidArg('The count id from whip_list_counts'),
      legislator: z.string().min(1).max(120).describe('Legislator id, full name, or last name on this count'),
      position: z.enum(POSITIONS).describe('yes, maybe, no, or not_asked'),
    },
    run: async (a, signal, ctx) => {
      const actor = personActor(ctx)
      const countId = a.count_id as string
      const count = await getCount(actor, countId, signal)
      const member = resolveRosterMember(count.roster, a.legislator as string)
      const res = await firmFetch<{
        result: { status: string; error?: string; current?: { position: Position; set_by: string | null; set_at: string | null } }
        tracker?: { id: string; version: number; tally: WhipTally }
      }>('whip', actor, '/v1/positions', {
        method: 'PUT',
        signal,
        body: { client_mutation_id: randomUUID(), tracker_id: countId, legislator_id: member.legislator_id, position: a.position },
      })
      if (res.result.status === 'rejected') {
        throw new Error(`The Whip did not record it (${res.result.error ?? 'rejected'}).`)
      }
      const tally = res.tracker?.tally
      return {
        recorded: res.result.status === 'applied' || res.result.status === 'duplicate',
        status: res.result.status,
        count_id: countId,
        bill: count.tracker.bill_number,
        legislator_id: member.legislator_id,
        legislator: member.legislator?.full_name ?? null,
        previous_position: member.position,
        position: res.result.current?.position ?? a.position,
        set_at: res.result.current?.set_at ?? null,
        // "superseded": a newer edit by someone on the team already holds; the app shows the same.
        note:
          res.result.status === 'superseded'
            ? 'A teammate set a newer position at the same moment, so theirs stands. Read the count again.'
            : null,
        tally: tally ? { yes: tally.yes, maybe: tally.maybe, no: tally.no, not_asked: tally.not_asked, need: tally.need, short_by: tally.short } : null,
        _cite: { id: countId },
      }
    },
    provenance: (data) => {
      const c = (data as { _cite?: { id: string } })._cite
      return c ? [countCite(c.id)] : []
    },
  },
  {
    name: 'whip_add_note',
    scope: 'firm',
    writes: true,
    title: 'Add a team note on a legislator',
    description:
      `${WRITE_WARNING} Adds a team note about one legislator on one of your firm's whip counts ` +
      '(for example what they said when asked). The note is shown to the whole team under your name. ' +
      'Up to 2000 characters. Needs a personal key; a firm-only key can read but not write.',
    inputSchema: {
      count_id: uuidArg('The count id from whip_list_counts'),
      legislator: z.string().min(1).max(120).describe('Legislator id, full name, or last name on this count'),
      note: z.string().min(1).max(2000).describe('The note text, as the person wants it written'),
    },
    run: async (a, signal, ctx) => {
      const actor = personActor(ctx)
      const countId = a.count_id as string
      const count = await getCount(actor, countId, signal)
      const member = resolveRosterMember(count.roster, a.legislator as string)
      const res = await firmFetch<{ note: WhipNote; duplicate: boolean }>('whip', actor, '/v1/notes', {
        method: 'POST',
        signal,
        body: { client_mutation_id: randomUUID(), legislator_id: member.legislator_id, tracker_id: countId, body: a.note },
      })
      return {
        added: true,
        count_id: countId,
        bill: count.tracker.bill_number,
        note: noteOut(res.note),
        _cite: { tracker: countId, note: { id: res.note.id, legislator_id: res.note.legislator_id } },
      }
    },
    provenance: (data) => {
      const c = (data as { _cite?: { tracker: string; note: { id: string; legislator_id: string } } })._cite
      return c ? [noteCite(c.note), countCite(c.tracker)] : []
    },
  },
  {
    name: 'whip_assign_legislator',
    scope: 'firm',
    writes: true,
    title: 'Assign a legislator to a teammate',
    description:
      `${WRITE_WARNING} Assigns one legislator on one of your firm's whip counts to a teammate, who ` +
      'then owns asking them. Name the teammate by email, first name, or "me"; "nobody" clears the ' +
      'assignment. Only people on your firm\'s team can be assigned. Needs a personal key; a firm-only ' +
      'key can read but not write.',
    inputSchema: {
      count_id: uuidArg('The count id from whip_list_counts'),
      legislator: z.string().min(1).max(120).describe('Legislator id, full name, or last name on this count'),
      teammate: z.string().min(1).max(200).describe('Teammate email or first name, "me", or "nobody" to clear'),
    },
    run: async (a, signal, ctx) => {
      const actor = personActor(ctx)
      const countId = a.count_id as string
      const [count, teamRes] = await Promise.all([
        getCount(actor, countId, signal),
        firmFetch<{ members: Array<WhipTeamMember> }>('whip', actor, '/v1/team', { signal }),
      ])
      const member = resolveRosterMember(count.roster, a.legislator as string)
      const teammate = resolveTeammate(teamRes.members ?? [], a.teammate as string)
      await firmFetch('whip', actor, `/v1/trackers/${encodeURIComponent(countId)}/roster/${encodeURIComponent(member.legislator_id)}`, {
        method: 'PATCH',
        signal,
        body: { assigned_user_id: teammate?.user_id ?? null },
      })
      return {
        assigned: true,
        count_id: countId,
        bill: count.tracker.bill_number,
        legislator_id: member.legislator_id,
        legislator: member.legislator?.full_name ?? null,
        assigned_to: teammate ? { name: teammate.name, email: teammate.email } : null,
        _cite: { id: countId },
      }
    },
    provenance: (data) => {
      const c = (data as { _cite?: { id: string } })._cite
      return c ? [countCite(c.id)] : []
    },
  },
]

/* ── The Clip ─────────────────────────────────────────────────────────────── */

interface ClipSpeaker {
  legislatorId: string | null
  name: string | null
  status: 'confirmed' | 'unverified' | 'unidentified'
}

interface ClipMoment {
  id: string
  hearingId: string
  hearingTitle: string
  hearingDate: string
  kind: string
  startMs: number
  endMs: number
  quote: string
  title: string | null
  speaker: ClipSpeaker
}

type ClipMember = ClipSpeaker & { momentCount: number; confirmedCount: number; unverifiedCount: number }

interface ClipRender {
  id: string
  status: 'queued' | 'rendering' | 'done' | 'failed'
  progress: number
  hearingId: string
  startMs: number
  endMs: number
  legislatorId: string | null
  layout: string
  createdAt: string
  error: string | null
  hearingTitle: string | null
  hearingDate: string | null
  speakerName: string | null
  durationMs: number
  quote: string | null
  title: string | null
}

interface ClipWindowSegment {
  idx: number
  startMs: number
  endMs: number
  text: string
  speaker: ClipSpeaker
}

interface ClipReview {
  token: string
  startMs: number
  endMs: number
  segmentIdxs: Array<number>
  quote: string
}

interface ClipWindow {
  hearingId: string
  hearingTitle: string
  hearingDate: string
  segments: Array<ClipWindowSegment>
  review: ClipReview
}

/**
 * Speaker identity only when a person confirmed it in The Clip. This server
 * names no speaker for a stretch of speech on a machine's word (server 3.0.0),
 * and Clip's unconfirmed guesses are exactly that.
 */
function speakerOut(s: ClipSpeaker) {
  return s.status === 'confirmed'
    ? { status: 'confirmed', legislator_id: s.legislatorId, name: s.legislatorId ? s.name : 'Not a legislator' }
    : { status: s.status, legislator_id: null, name: null }
}

function mediaTranscript(hearingId: string): McpLocator {
  return substratePath('media', `/api/modules/media/hearings/${encodeURIComponent(hearingId)}/transcript`)
}

function clipOut(r: ClipRender) {
  return {
    clip_id: r.id,
    title: r.title,
    status: r.status,
    progress: r.status === 'done' ? 1 : r.progress,
    ready: r.status === 'done',
    error: r.error,
    hearing_id: r.hearingId,
    hearing: r.hearingTitle,
    hearing_date: r.hearingDate,
    start_ms: r.startMs,
    end_ms: r.endMs,
    duration_ms: r.durationMs,
    speaker: r.legislatorId ? r.speakerName : 'Not a legislator',
    quote: r.quote,
    created_at: r.createdAt,
    open_in: 'The Clip, under your clips',
  }
}

function clipCites(rs: ReadonlyArray<Pick<ClipRender, 'id' | 'hearingId' | 'startMs'>>): Array<McpProvenanceEntry> {
  return rs.flatMap((r, i) => [
    cited(r.id, 'clip', substratePath('clip', `/v1/renders/${encodeURIComponent(r.id)}`)),
    citedTranscript(r.hearingId, r.startMs, mediaTranscript(r.hearingId), i),
  ])
}

const CLIP_400: Record<string, string> = {
  'range invalid': 'The start and end must be whole milliseconds, with the end after the start.',
  range_invalid: 'The start and end must be whole milliseconds, with the end after the start.',
  too_long: 'A clip can be at most 90 seconds.',
  out_of_bounds: 'That range is outside the hearing\'s recording.',
  no_speech: 'No one speaks in that range, so there is nothing to caption.',
  timing_unreliable: 'The transcript timing in that range is not reliable enough to cut a clip. Pick a nearby range.',
  'title invalid': 'The title must be text of at most 120 characters.',
  'legislatorId invalid': 'That speaker is not a known legislator id.',
  too_many_renders: 'You already have 3 clips being made. Wait for one to finish, then try again.',
  review_required: 'Open this exact passage with clip_create before confirming its speaker. Retain the returned review_token and review_segment_idxs.',
  review_changed: 'The passage or its review has changed or expired. Open it again, show the current quote and range, and ask for a new confirmation. Do not reuse the previous approval.',
  speaker_not_confirmed: 'The selected passage is not fully confirmed for this review. Open it again and ask the person to confirm the complete range.',
}

function clipFailure(err: unknown): never {
  if (err instanceof FirmApiError && (err.status === 400 || err.status === 409 || err.status === 429) && err.code && CLIP_400[err.code]) {
    throw new Error(CLIP_400[err.code])
  }
  throw err
}

const clipTools: Array<ToolDef> = [
  {
    name: 'clip_search_moments',
    scope: 'firm',
    title: 'Find hearing moments to clip',
    description:
      'Search recorded Arkansas legislative hearings for moments worth clipping, the same search The Clip ' +
      'app runs (by words said, a member\'s name, or a bill number like "HB 1001"). A name here matches ' +
      'words said about the member; to find the member speaking, use clip_member_moments. Each moment gives the ' +
      'hearing id, start and end in milliseconds, and the verbatim words, which is what clip_create needs. ' +
      'A speaker is named only when someone confirmed them in The Clip; otherwise the speaker is reported ' +
      'unverified with no name.',
    inputSchema: {
      query: z.string().min(2).max(200).describe('Words said, a member\'s name, or a bill number'),
      limit: intRange(1, 25, 'Max moments (default 10)'),
    },
    run: async (a, signal, ctx) => {
      const actor = firmActor(ctx)
      const res = await firmFetch<{ moments: Array<ClipMoment> }>('clip', actor, `/v1/search?q=${encodeURIComponent(a.query as string)}`, { signal })
      const moments = (res.moments ?? []).slice(0, (a.limit as number | undefined) ?? 10)
      return {
        moments: moments.map((m) => ({
          hearing_id: m.hearingId,
          hearing: m.hearingTitle,
          hearing_date: m.hearingDate,
          kind: m.kind,
          start_ms: m.startMs,
          end_ms: m.endMs,
          quote: m.quote,
          title: m.title,
          speaker: speakerOut(m.speaker),
        })),
      }
    },
    provenance: (data) => {
      const moments = (data as { moments?: Array<{ hearing_id: string; start_ms: number }> }).moments ?? []
      return moments.map((m, i) => citedTranscript(m.hearing_id, m.start_ms, mediaTranscript(m.hearing_id), i))
    },
  },
  {
    name: 'clip_member_moments',
    scope: 'firm',
    title: 'Find one member\'s moments to clip',
    description:
      'The hearing moments The Clip links to one legislator, the same list as the member\'s page in the app. ' +
      'Use this for "a clip of this member talking". A moment with speaker status confirmed was confirmed by a ' +
      'person. Any other status is a machine\'s guess at who is speaking: say so, and do not tell the person it ' +
      'is this member. Only they can confirm it, after watching it in The Clip. To clip it on their word, pass ' +
      'legislator_id to clip_create as speaker_legislator_id. First obtain the exact quote/range review; ' +
      'only after the person confirms it, repeat with the returned review_token and review_segment_idxs and confirm_speaker:true.',
    inputSchema: {
      member: z.string().min(2).max(200).describe('The legislator\'s name or id'),
      limit: intRange(1, 25, 'Max moments (default 10). Confirmed moments come first.'),
    },
    run: async (a, signal, ctx) => {
      const actor = firmActor(ctx)
      const typed = (a.member as string).trim()
      let id = typed
      if (!UUID.test(typed)) {
        const q = stripTitle(norm(typed))
        const res = await firmFetch<{ members: Array<ClipMember> }>('clip', actor, `/v1/members?q=${encodeURIComponent(q)}`, { signal })
        const members = res.members ?? []
        const exact = members.filter((m) => norm(m.name) === q)
        const hits = exact.length === 1 ? exact : members
        if (hits.length === 0) throw new Error(`No legislator matches "${typed}".`)
        if (hits.length > 1) {
          throw new Error(`More than one legislator matches "${typed}": ${hits.map((m) => `${m.name} (${m.legislatorId})`).join('; ')}. Use the id.`)
        }
        id = hits[0].legislatorId as string
      }
      const res = await firmFetch<{ member: ClipMember; moments: Array<ClipMoment> }>('clip', actor, `/v1/members/${encodeURIComponent(id)}`, { signal })
      const rank = (m: ClipMoment) => (m.speaker.status === 'confirmed' ? 0 : 1)
      const moments = [...res.moments].sort((x, y) => rank(x) - rank(y)).slice(0, (a.limit as number | undefined) ?? 10)
      return {
        member: {
          legislator_id: res.member.legislatorId,
          name: res.member.name,
          moment_count: res.member.momentCount,
          confirmed_count: res.member.confirmedCount,
        },
        moments: moments.map((m) => ({
          hearing_id: m.hearingId,
          hearing: m.hearingTitle,
          hearing_date: m.hearingDate,
          kind: m.kind,
          start_ms: m.startMs,
          end_ms: m.endMs,
          quote: m.quote,
          title: m.title,
          speaker: speakerOut(m.speaker),
        })),
      }
    },
    provenance: (data) => {
      const moments = (data as { moments?: Array<{ hearing_id: string; start_ms: number }> }).moments ?? []
      return moments.map((m, i) => citedTranscript(m.hearing_id, m.start_ms, mediaTranscript(m.hearing_id), i))
    },
  },
  {
    name: 'clip_list_my_clips',
    scope: 'firm',
    title: 'List your clips',
    description:
      'The clips you have made in The Clip under this firm, newest first, with each one\'s title, status ' +
      '(queued, rendering, done or failed), hearing, time range, speaker and words. Clips are personal in ' +
      'The Clip: you see your own. Optional `query` keeps clips whose title, words, speaker or hearing ' +
      'contain it. Needs a personal key.',
    inputSchema: {
      query: z.string().max(200).optional().describe('Keep clips whose title, words, speaker or hearing contain this'),
      limit: intRange(1, 50, 'Max clips (default 20)'),
    },
    run: async (a, signal, ctx) => {
      const actor = personActor(ctx, CLIP_NEEDS_PERSON_MESSAGE)
      const res = await firmFetch<{ renders: Array<ClipRender> }>('clip', actor, '/v1/me/renders', { signal })
      const want = norm(a.query as string | undefined)
      const rows = [...(res.renders ?? [])]
        .sort((x, y) => y.createdAt.localeCompare(x.createdAt))
        .filter((r) => !want || [r.title, r.quote, r.speakerName, r.hearingTitle].some((f) => norm(f).includes(want)))
        .slice(0, (a.limit as number | undefined) ?? 20)
      return { clips: rows.map(clipOut), _cite: rows.map((r) => ({ id: r.id, hearingId: r.hearingId, startMs: r.startMs })) }
    },
    provenance: (data) => clipCites((data as { _cite?: Array<ClipRender> })._cite ?? []),
  },
  {
    name: 'clip_get',
    scope: 'firm',
    title: 'Check one of your clips',
    description:
      'One clip you made in The Clip: its status and progress while it renders, then done (or failed with ' +
      'the reason). Use after clip_create to see when it is ready. Needs a personal key.',
    inputSchema: { clip_id: uuidArg('The clip id from clip_create or clip_list_my_clips') },
    run: async (a, signal, ctx) => {
      const actor = personActor(ctx, CLIP_NEEDS_PERSON_MESSAGE)
      const r = await firmFetch<ClipRender>('clip', actor, `/v1/renders/${encodeURIComponent(a.clip_id as string)}`, { signal })
      return { clip: clipOut(r), _cite: [{ id: r.id, hearingId: r.hearingId, startMs: r.startMs }] }
    },
    provenance: (data) => clipCites((data as { _cite?: Array<ClipRender> })._cite ?? []),
  },
  {
    name: 'clip_create',
    scope: 'firm',
    writes: true,
    title: 'Make a clip from a hearing moment',
    description:
      'THIS CREATES A CLIP IN YOUR CLIP WORKSPACE: it is made exactly like a clip made in The Clip app, ' +
      'under your name in this firm, and appears in your clips there. Give the hearing id and the start ' +
      'and end in milliseconds (at most 90 seconds; clip_search_moments gives all three) and a short title. ' +
      'First call returns created:false with the exact quote, range, speaker suggestions, review_token and ' +
      'review_segment_idxs. Nothing is saved, even when an upstream speaker label says confirmed. Show the ' +
      'person that exact passage and ask who is speaking. Only after their explicit confirmation, call again ' +
      'with speaker_legislator_id (or speaker_not_a_legislator), confirm_speaker:true, and the unchanged ' +
      'review_token and review_segment_idxs from that response. Never fetch a fresh token to reuse an old ' +
      'approval. Changed or expired evidence requires a new review and confirmation. ' +
      'Rendering takes a minute or two; check with clip_get. Needs a personal key.',
    inputSchema: {
      hearing_id: uuidArg('The hearing id (from clip_search_moments, list_recent_hearings or search_transcripts)'),
      start_ms: z.number().int().min(0).describe('Clip start, milliseconds into the hearing'),
      end_ms: z.number().int().min(1).describe('Clip end, milliseconds into the hearing (at most 90 s after start)'),
      title: z.string().min(1).max(120).describe('A short title for the clip'),
      speaker_legislator_id: z.string().regex(UUID, 'a UUID').optional().describe('The legislator speaking, when the person has named them'),
      speaker_not_a_legislator: z.boolean().optional().describe('True when the person says the speaker is not a legislator'),
      confirm_speaker: z.boolean().optional().describe('Record the person\'s confirmation of the speaker in The Clip. Only on their word.'),
      review_token: z.string().min(1).max(100).optional().describe('Unchanged review_token from the exact passage the person reviewed. Required with confirm_speaker:true.'),
      review_segment_idxs: z.array(z.number().int().min(0)).min(1).max(200).optional().describe('Unchanged review_segment_idxs from the reviewed response. Required with confirm_speaker:true.'),
      layout: z.enum(['9x16', '1x1']).optional().describe('9x16 (vertical, default) or 1x1 (square)'),
    },
    run: async (a, signal, ctx) => {
      const actor = personActor(ctx, CLIP_NEEDS_PERSON_MESSAGE)
      const hearingId = a.hearing_id as string
      const startMs = a.start_ms as number
      const endMs = a.end_ms as number
      if (endMs <= startMs) throw new Error(CLIP_400.range_invalid)
      if (endMs - startMs > 90_000) throw new Error(CLIP_400.too_long)
      if (a.speaker_not_a_legislator === true && a.speaker_legislator_id) {
        throw new Error('Give either speaker_legislator_id or speaker_not_a_legislator, not both.')
      }

      if (a.confirm_speaker !== true) {
        const window = await firmFetch<ClipWindow>(
          'clip', actor,
          `/v1/hearings/${encodeURIComponent(hearingId)}/window?startMs=${startMs}&endMs=${endMs}`,
          { signal },
        ).catch(clipFailure)
        const review = window.review
        const selected = (window.segments ?? []).filter((s) => s.endMs > startMs && s.startMs < endMs)
        const ids = new Set(selected.map((s) => s.idx))
        if (!review || window.hearingId !== hearingId || review.startMs !== startMs || review.endMs !== endMs
          || typeof review.token !== 'string' || !review.token || review.token.length > 100
          || !Array.isArray(review.segmentIdxs) || review.segmentIdxs.length !== ids.size
          || new Set(review.segmentIdxs).size !== review.segmentIdxs.length
          || !review.segmentIdxs.every((i) => Number.isInteger(i) && ids.has(i))
          || typeof review.quote !== 'string') {
          throw new Error('The Clip did not return a valid review of the requested passage. Nothing was saved.')
        }
        if (!review.segmentIdxs.length || !review.quote.trim()) throw new Error(CLIP_400.no_speech)
        return {
          created: false,
          reason: 'Review this exact quote, time range and speaker with the person. Nothing was saved. ' +
            'After their confirmation, repeat with their speaker choice, confirm_speaker:true, and the unchanged ' +
            'review_token and review_segment_idxs below.',
          hearing_id: window.hearingId,
          hearing: window.hearingTitle,
          hearing_date: window.hearingDate,
          start_ms: review.startMs,
          end_ms: review.endMs,
          quote: review.quote,
          review_token: review.token,
          review_segment_idxs: review.segmentIdxs,
          speaker_review_required: true,
          segments: selected.map((s) => ({
            start_ms: s.startMs,
            end_ms: s.endMs,
            text: s.text,
            // Upstream labels are suggestions, not a review of this quote.
            speaker: { status: 'review_required', legislator_id: null, name: null },
            clip_suggestion_unconfirmed: s.speaker.name
              ? { legislator_id: s.speaker.legislatorId, name: s.speaker.name }
              : null,
          })),
        }
      }

      const reviewToken = a.review_token as string | undefined
      const segmentIdxs = a.review_segment_idxs as Array<number> | undefined
      if (!reviewToken || !segmentIdxs?.length) throw new Error(CLIP_400.review_required)
      if (new Set(segmentIdxs).size !== segmentIdxs.length) throw new Error('Use the unchanged review_segment_idxs from the reviewed passage.')
      const legislatorId = a.speaker_not_a_legislator === true ? null : a.speaker_legislator_id as string | undefined
      if (legislatorId === undefined) throw new Error('The person must name the speaker or confirm speaker_not_a_legislator for this exact passage.')

      // Never fetch/replace the token in the approval path. The API validates
      // this retained proof against the current actor, range and source bytes.
      await firmFetch('clip', actor, '/v1/confirmations', {
        method: 'POST', signal,
        body: { hearingId, segmentIdxs, legislatorId, startMs, endMs, reviewToken },
      }).catch(clipFailure)
      const rec = await firmFetch<ClipRender>('clip', actor, '/v1/renders', {
        method: 'POST', signal,
        body: { hearingId, startMs, endMs, legislatorId, reviewToken,
          layout: (a.layout as string | undefined) ?? '9x16', roomVideo: true, title: a.title },
      }).catch(clipFailure)
      return {
        created: true,
        speaker_confirmed_now: true,
        clip: clipOut(rec),
        _cite: [{ id: rec.id, hearingId: rec.hearingId, startMs: rec.startMs }],
      }
    },
    provenance: (data) => {
      const d = data as { created?: boolean; _cite?: Array<ClipRender>; hearing_id?: string; segments?: Array<{ start_ms: number }> }
      if (d.created) return clipCites(d._cite ?? [])
      return (d.segments ?? []).map((s, i) => citedTranscript(d.hearing_id!, s.start_ms, mediaTranscript(d.hearing_id!), i))
    },
  },
]

/* ── The Square ───────────────────────────────────────────────────────────── */

function sourceUrl(sources: ReadonlyArray<SquareSource> | undefined, id: string | null | undefined): string | null {
  if (!id) return null
  return sources?.find((s) => s.id === id)?.url ?? null
}

function itemPath(id: string): McpLocator {
  return substratePath('platform', `/api/docket/items/${encodeURIComponent(id)}`)
}

function meetingPath(id: string): McpLocator {
  return substratePath('platform', `/api/docket/meetings/${encodeURIComponent(id)}`)
}

function bodyPath(id: string, zip: string): McpLocator {
  return substratePath('platform', `/api/docket/bodies/${encodeURIComponent(id)}?zip=${encodeURIComponent(zip)}`)
}

function outcomeOut(o: Record<string, unknown> | null | undefined) {
  if (!o) return null
  return {
    status: o.status ?? null,
    label: o.label ?? null,
    vote_kind: o.vote_kind ?? null,
    yes: o.yes ?? null,
    no: o.no ?? null,
    abstain: o.abstain ?? null,
    absent: o.absent ?? null,
    decided_on: o.decided_on ?? null,
    as_written: o.as_written ?? null,
    from: o.source_kind ?? null,
    source_url: o.source_url ?? null,
  }
}

function bodyOut(b: Record<string, unknown>) {
  const cov = (b.coverage ?? {}) as Record<string, unknown>
  return {
    body_id: b.id,
    name: b.name,
    kind: b.kind,
    level: b.level,
    government: b.jurisdiction_name ?? null,
    seats: b.seat_count ?? null,
    schedule: b.schedule_text ?? null,
    website: b.website_url ?? null,
    has: { agendas: cov.agendas ?? null, minutes: cov.minutes ?? null, named_votes: cov.named_votes ?? null, video: cov.video ?? null },
    coverage_note: cov.note ?? null,
  }
}

function meetingRow(m: Record<string, unknown>) {
  return {
    meeting_id: m.id,
    date: m.date ?? null,
    title: m.title_as_posted ?? null,
    status: m.status ?? null,
    items: m.item_count ?? null,
    votes: m.vote_count ?? null,
  }
}

const SQUARE_NOTE =
  'Public local government records gathered by The Square from each body\'s own agendas, minutes and ' +
  'videos. Coverage is listed per body; quote outcomes as the minutes word them.'

const squareTools: Array<ToolDef> = [
  {
    name: 'square_search',
    scope: 'commodity',
    title: 'Search local government records',
    description:
      'Search The Square\'s Arkansas local government records (city councils, county quorum courts, school ' +
      'boards, planning commissions) for agenda items by words or meaning: ordinances, rezonings, contracts, ' +
      'appropriations. Each hit gives item_id and meeting_id; read them with square_get_item (outcome and ' +
      'roll call) and square_get_meeting. Optional `body` keeps hits whose body name contains it (e.g. ' +
      '"Quorum Court", "Russellville"). ' + SQUARE_NOTE,
    inputSchema: {
      query: z.string().min(2).max(300).describe('What to look for'),
      body: z.string().max(120).optional().describe('Keep hits whose body name contains this'),
      date_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD').optional().describe('Meetings on or after (YYYY-MM-DD)'),
      date_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD').optional().describe('Meetings on or before (YYYY-MM-DD)'),
      limit: intRange(1, 50, 'Max hits (default 15)'),
    },
    run: async (a, signal) => {
      const want = norm(a.body as string | undefined)
      const limit = (a.limit as number | undefined) ?? 15
      const res = await searchLocal(
        { q: a.query as string, date_from: a.date_from as string | undefined, date_to: a.date_to as string | undefined, limit: want ? 50 : limit },
        signal,
      )
      const hits = (res.hits ?? [])
        .filter((h) => h.cite?.local_item_id && (!want || norm(h.cite.body).includes(want)))
        .slice(0, limit)
      return {
        hits: hits.map((h) => ({
          item_id: h.cite!.local_item_id!,
          meeting_id: h.cite!.local_meeting_id ?? null,
          date: h.cite!.meeting_date ?? h.date,
          body: h.cite!.body ?? null,
          title: h.title,
          snippet: h.snippet,
          matched: h.matched ?? null,
        })),
        search_degraded: res.degraded ? (res.degraded_reason ?? 'meaning search unavailable; keyword results only') : null,
      }
    },
    provenance: (data) => ((data as { hits?: Array<{ item_id: string }> }).hits ?? []).map((h) => cited(h.item_id, 'local_item', itemPath(h.item_id))),
  },
  {
    name: 'square_list_governments',
    scope: 'commodity',
    title: 'List local governments The Square covers',
    description:
      'Without a zip: the places (zip codes) The Square covers. With a zip: every local government body ' +
      'serving it (city council, quorum court, school board, planning commission and others), with what ' +
      'The Square has for each (agendas, minutes, named roll call votes, video). Use body_id and the zip ' +
      'with square_get_body. ' + SQUARE_NOTE,
    inputSchema: {
      zip: z.string().regex(/^\d{5}$/, 'five digits').optional().describe('A covered Arkansas zip code'),
    },
    run: async (a, signal) => {
      if (!a.zip) {
        const res = await listPlaces(signal)
        return { places: res.places, note: 'Pass one of these zips to list the bodies that serve it.' }
      }
      const place = await getPlace(a.zip as string, signal)
      return {
        zip: place.zip,
        place: place.name,
        bodies: (place.bodies ?? []).map((b) => bodyOut(b as unknown as Record<string, unknown>)),
      }
    },
    provenance: (data) => {
      const d = data as { zip?: string; bodies?: Array<{ body_id: string }> }
      if (!d.zip) {
        return [unavailable('square_places', 'local_body', 'The covered-places list is a directory of where The Square has records, not a record itself.')]
      }
      return (d.bodies ?? []).map((b) => cited(b.body_id, 'local_body', bodyPath(b.body_id, d.zip!)))
    },
  },
  {
    name: 'square_get_body',
    scope: 'commodity',
    title: 'Read a local government body',
    description:
      'One local government body (a city council, quorum court, school board): its members with their ' +
      'recent recorded votes, its upcoming and recent meetings, and what The Square covers for it. Needs ' +
      'a zip the body serves (from square_list_governments). Page older meetings with `before`. ' + SQUARE_NOTE,
    inputSchema: {
      body_id: uuidArg('The body id from square_list_governments'),
      zip: z.string().regex(/^\d{5}$/, 'five digits').describe('A covered zip this body serves'),
      before: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD').optional().describe('Recent meetings before this date (from next_before)'),
      limit: intRange(1, 50, 'Recent meetings per page (default 10)'),
    },
    run: async (a, signal) => {
      const res = await getBody(a.body_id as string, { zip: a.zip as string, before: a.before as string | undefined, limit: a.limit as number | undefined }, signal)
      return {
        zip: res.zip,
        body: bodyOut(res.body as unknown as Record<string, unknown>),
        votes_note: res.votes_note,
        members: (res.members ?? []).map((m) => ({
          name: m.name ?? null,
          role: m.role ?? null,
          seat: (m.seat as Record<string, unknown> | null)?.label ?? null,
          party: m.party ?? null,
          recent_votes: ((m.recent_votes as Array<Record<string, unknown>> | undefined) ?? []).slice(0, 10).map((v) => ({
            item_id: v.item_id,
            date: v.date,
            title: v.title,
            position: v.position,
            outcome: v.outcome_label ?? null,
          })),
        })),
        upcoming_meetings: (res.upcoming ?? []).map(meetingRow),
        recent_meetings: (res.recent ?? []).map(meetingRow),
        next_before: res.next_before,
      }
    },
    provenance: (data) => {
      const d = data as { zip: string; body: { body_id: string }; upcoming_meetings: Array<{ meeting_id: string }>; recent_meetings: Array<{ meeting_id: string }> }
      return [
        cited(d.body.body_id, 'local_body', bodyPath(d.body.body_id, d.zip)),
        ...[...d.upcoming_meetings, ...d.recent_meetings].map((m) => cited(m.meeting_id, 'local_meeting', meetingPath(m.meeting_id))),
      ]
    },
  },
  {
    name: 'square_get_meeting',
    scope: 'commodity',
    title: 'Read a local government meeting',
    description:
      'One local government meeting: the body, date, status, links to the posted agenda, minutes and video, ' +
      'and every agenda item with its outcome (passed, failed, tabled, with vote counts when the minutes ' +
      'give them). Read an item\'s roll call with square_get_item. ' + SQUARE_NOTE,
    inputSchema: { meeting_id: uuidArg('The meeting id') },
    run: async (a, signal) => {
      const m = await getMeeting(a.meeting_id as string, signal)
      const agendaUrl = sourceUrl(m.sources, m.agenda_source_id as string | null)
      const minutesUrl = sourceUrl(m.sources, m.minutes_source_id as string | null)
      const video = (m.video ?? null) as Record<string, unknown> | null
      return {
        meeting_id: m.id,
        body: bodyOut(m.body as unknown as Record<string, unknown>),
        date: m.date ?? null,
        starts_at: m.time_known ? (m.starts_at ?? null) : null,
        title: m.title_as_posted ?? null,
        status: m.status ?? null,
        location: (m.location as Record<string, unknown> | null)?.address ?? (m.location as Record<string, unknown> | null)?.name ?? null,
        agenda_url: agendaUrl,
        minutes_url: minutesUrl,
        video_url: (video?.url as string | undefined) ?? null,
        items: (m.all_items ?? []).map((it) => ({
          item_id: it.id,
          number: it.number,
          kind: it.kind,
          title: it.title,
          title_as_posted: it.title_as_posted === it.title ? undefined : it.title_as_posted,
          outcome: outcomeOut(it.outcome as unknown as Record<string, unknown>),
        })),
        _cite: { minutesUrl, agendaUrl },
      }
    },
    provenance: (data) => {
      const d = data as { meeting_id: string; items: Array<{ item_id: string; outcome: { source_url: string | null } | null }>; _cite: { minutesUrl: string | null; agendaUrl: string | null } }
      return [
        cited(d.meeting_id, 'local_meeting', preferUrl(d._cite.minutesUrl ?? d._cite.agendaUrl, meetingPath(d.meeting_id))),
        ...d.items.map((it) => cited(it.item_id, 'local_item', preferUrl(it.outcome?.source_url, itemPath(it.item_id)))),
      ]
    },
  },
  {
    name: 'square_get_item',
    scope: 'commodity',
    title: 'Read a local agenda item and its roll call',
    description:
      'One agenda item at a local government meeting: the wording as posted, a plain-language title (and an ' +
      'AI summary when one was written from the source, labeled as such), any dollar amounts as written, ' +
      'the outcome as the minutes word it, and the roll call (each member\'s yes, no, abstain or absent) ' +
      'when the minutes record one. Earlier items on the same question are listed under history. ' + SQUARE_NOTE,
    inputSchema: { item_id: uuidArg('The item id from square_search or square_get_meeting') },
    run: async (a, signal) => {
      const it = await getItem(a.item_id as string, signal)
      const meeting = it.meeting ?? {}
      const itemUrl = sourceUrl(it.sources, it.plain?.source_id)
      return {
        item_id: it.id,
        meeting_id: (meeting.id as string | undefined) ?? null,
        meeting_date: (meeting.date as string | undefined) ?? null,
        meeting_title: (meeting.title_as_posted as string | undefined) ?? null,
        body: bodyOut(it.body as unknown as Record<string, unknown>),
        number: it.number,
        kind: it.kind,
        section: it.section,
        title_as_posted: it.title_as_posted,
        text_as_posted: it.text_as_posted,
        plain_title: it.plain?.title ?? null,
        ai_summary: it.plain?.method === 'ai_from_source' ? (it.plain.summary ?? null) : null,
        sponsor_as_written: it.sponsor_as_written,
        case_numbers: it.case_numbers,
        money_as_written: (it.money ?? []).map((x) => ({ amount_cents: x.amount_cents, as_written: x.as_written, context: x.context })),
        outcome: outcomeOut(it.outcome as unknown as Record<string, unknown>),
        roll_call: it.roll_call
          ? {
              votes: it.roll_call.votes.map((v) => ({ name: v.name, position: v.position })),
              source_url: sourceUrl(it.sources, it.roll_call.source_id),
            }
          : null,
        history: (it.history ?? []).map((h) => ({
          item_id: h.id ?? h.item_id ?? null,
          date: h.date ?? null,
          title: h.title ?? null,
          outcome: (h.outcome as Record<string, unknown> | undefined)?.label ?? null,
        })),
        source_documents: (it.sources ?? []).map((s) => ({ kind: s.kind, title: s.title, url: s.url, publisher: s.publisher })),
        _cite: { itemUrl, meetingId: (meeting.id as string | undefined) ?? null },
      }
    },
    provenance: (data) => {
      const d = data as { item_id: string; outcome: { source_url: string | null } | null; _cite: { itemUrl: string | null; meetingId: string | null } }
      const entries = [cited(d.item_id, 'local_item', preferUrl(d.outcome?.source_url ?? d._cite.itemUrl, itemPath(d.item_id)))]
      if (d._cite.meetingId) entries.push(cited(d._cite.meetingId, 'local_meeting', meetingPath(d._cite.meetingId)))
      return entries
    },
  },
]

/**
 * Every tool this module adds, in the order `tools/list` shows them. A `_cite`
 * field on a result is a hand-off to that tool's provenance extractor (response
 * fields the caller does not need to read) and is removed before the result is
 * returned (`stripInternal`).
 */
export const FIRM_TOOL_DEFS: ReadonlyArray<ToolDef> = [...whipTools, ...clipTools, ...squareTools]

/** Remove the `_cite` hand-off from a result, after provenance is extracted. */
export function stripInternal(data: unknown): unknown {
  if (typeof data !== 'object' || data === null || Array.isArray(data) || !('_cite' in data)) return data
  const { _cite: _ignored, ...rest } = data as Record<string, unknown>
  return rest
}
