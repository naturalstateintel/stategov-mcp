/**
 * A person's own StateGov alert settings, from chat (server 3.7.0, W106C).
 *
 * Lets a person's own AI assistant read and change how StateGov alerts them:
 * the cadence presets StateGov One offers (Session Live, Daily Brief, Quiet),
 * each channel (in-app, email, text, push), single category cells, the digest
 * schedule, and each watch list's own alert setting.
 *
 * Mapped one to one onto platform-api's alert settings:
 *
 *   - The unified alert policy (`api/alert_policy.py`, `GET`/`PATCH
 *     /me/alert-policy`), reached through its service twin
 *     `/api/service/alert-policy`: same body (`rules`, `digest_schedule`,
 *     `preset`, `reset`, `revision`) and same answer.
 *   - Each watch list's alert setting (`api/follows.py`, `PUT
 *     /follows/groups/{id}/alerts`), read from `/api/service/follows` and
 *     written through `/api/service/follows/groups/{id}/alerts`.
 *
 * Same trust model as the watch list tools (`stateleg-follows.ts`): a shared
 * secret proves the caller is this server, the acting user comes only from the
 * server-resolved principal (`ctx.clerkUserId`), and the principal's org rides
 * along so platform-api applies that org's AI policy and its locked cells. A
 * person can only ever change their own settings; an org admin's locks hold.
 *
 * When platform-api does not serve the service twin yet (404), the tools say
 * alert settings are not connected, and nothing else is touched.
 */
import { z } from 'zod'

import { FollowsApiError, followsFetch, platformServiceFetch, type FollowGroup } from '../server/stateleg-follows'
import {
  WATCH_LIST_ID_RE,
  hasActingOrg,
  isWatchListGroup,
  listScopeLabel,
  readAllFollowGroups,
  type ScopedFollowGroup,
} from './watch-lists'
import { cited, substratePath, type McpProvenanceEntry } from './provenance'
import type { StatelegToolContext, ToolDef } from './stateleg-tools'

/* ── The vocabulary (platform-api `alert_policy.py`) ──────────────────────── */

export const ALERT_CATEGORIES = ['agendas', 'hearings', 'bill_moves', 'amendments', 'documents', 'topics', 'team'] as const
export const ALERT_CHANNELS = ['in_app', 'email', 'sms', 'push'] as const
export const ALERT_CADENCES = ['off', 'immediate', 'digest'] as const
export const ALERT_PRESETS = ['session_live', 'daily_brief', 'quiet'] as const
/** Watch list alert stages (platform-api `workers/list_alerts.py` STAGES). */
export const LIST_ALERT_STAGES = ['hearing', 'amended', 'floor_vote', 'final', 'new_filing'] as const
export const LIST_ALERT_MODES = ['all', 'stages', 'off'] as const

type Category = (typeof ALERT_CATEGORIES)[number]
type Channel = (typeof ALERT_CHANNELS)[number]
type Cadence = (typeof ALERT_CADENCES)[number]
type Preset = (typeof ALERT_PRESETS)[number]

const PRESET_LABELS: Record<Preset, string> = {
  session_live: 'Session Live',
  daily_brief: 'Daily Brief',
  quiet: 'Quiet',
}

const CATEGORY_LABELS: Record<Category, string> = {
  agendas: 'Agendas',
  hearings: 'Hearings',
  bill_moves: 'Bill movement',
  amendments: 'Amendments',
  documents: 'Documents',
  topics: 'Watchlist topics',
  team: 'Team & reviews',
}

/** in_app is only off or immediate; the rest can also be a digest. */
const CHANNEL_CADENCES: Record<Channel, ReadonlyArray<Cadence>> = {
  in_app: ['off', 'immediate'],
  email: ['off', 'immediate', 'digest'],
  sms: ['off', 'immediate', 'digest'],
  push: ['off', 'immediate', 'digest'],
}

/**
 * The cells each preset writes, copied from platform-api `_preset()`. Used only
 * to say which preset the current settings match; the write itself sends the
 * preset name and platform-api applies it.
 */
const LIVE_CATS: ReadonlyArray<Category> = ['agendas', 'hearings', 'bill_moves', 'amendments', 'team']
const BRIEF_NOW: ReadonlyArray<Category> = ['hearings', 'team']
const BRIEF_DIGEST: ReadonlyArray<Category> = ['agendas', 'bill_moves', 'amendments', 'topics']

function presetCells(name: Preset): Partial<Record<Category, Partial<Record<Channel, Cadence>>>> {
  const out: Partial<Record<Category, Partial<Record<Channel, Cadence>>>> = {}
  if (name === 'session_live') {
    for (const c of LIVE_CATS) out[c] = { in_app: 'immediate', email: 'immediate', push: 'immediate' }
    out.topics = { in_app: 'immediate', email: 'digest', push: 'off' }
    out.documents = { in_app: 'off', email: 'off', push: 'off' }
  } else if (name === 'daily_brief') {
    for (const c of BRIEF_NOW) out[c] = { in_app: 'immediate', email: 'immediate', sms: 'off', push: 'off' }
    for (const c of BRIEF_DIGEST) out[c] = { in_app: 'immediate', email: 'digest', sms: 'off', push: 'off' }
    out.documents = { in_app: 'off', email: 'off', sms: 'off', push: 'off' }
  } else {
    for (const c of ALERT_CATEGORIES) out[c] = { in_app: 'immediate', email: 'off', sms: 'off', push: 'off' }
  }
  return out
}

/** The preset whose every cell matches the current cadences, else null. */
export function matchingPreset(rules: Record<string, Record<string, { cadence?: string }>> | undefined): Preset | null {
  if (!rules) return null
  for (const p of ALERT_PRESETS) {
    const cells = presetCells(p)
    const all = Object.entries(cells).every(([cat, row]) =>
      Object.entries(row ?? {}).every(([ch, cadence]) => rules[cat]?.[ch]?.cadence === cadence),
    )
    if (all) return p
  }
  return null
}

/* ── platform-api shapes ──────────────────────────────────────────────────── */

interface PolicyCell {
  cadence: Cadence
  source: string
  locked: boolean
  deliverable: boolean
  blocked_reason: string | null
}

interface ChannelReadiness {
  ready: boolean
  blocked_reason: string | null
  [k: string]: unknown
}

export interface AlertPolicy {
  user_id?: string
  workspace: string
  tenant_key: string | null
  rules: Record<string, Record<string, PolicyCell>>
  digest_schedule: Record<string, unknown> & { source?: string; locked?: boolean }
  channels: Record<string, ChannelReadiness>
  status: string
  has_overrides: boolean
  locked_count: number
  revision: number
}

type ListAlerts = NonNullable<FollowGroup['alerts']>
type GroupWithAlerts = ScopedFollowGroup

/* ── Identity and calls ───────────────────────────────────────────────────── */

export { WATCH_LIST_ID_RE }

export const NO_PERSON_ALERTS_MESSAGE =
  'Alert settings belong to a person, and this key is not tied to one. ' +
  'Create a personal key in Connect AI in StateGov, or connect StateGov to your assistant with your own sign-in.'

const NOT_CONNECTED = 'Alert settings are not connected to this AI server yet. Tell your StateGov contact.'

function person(ctx: StatelegToolContext | undefined): { userId: string; orgId: string | null } {
  const userId = ctx?.clerkUserId?.trim()
  if (!userId) throw new Error(NO_PERSON_ALERTS_MESSAGE)
  // The raw org goes through: `platformServiceFetch` trims it and refuses a
  // blank or malformed one (INVALID_ORG) instead of silently dropping the org,
  // which would skip that org's AI policy.
  return { userId, orgId: ctx?.clerkOrgId ?? null }
}

/** The person's words for a refusal from the alert policy routes. */
function policyFailure(err: unknown): never {
  if (err instanceof FollowsApiError) {
    if (err.status === 404) throw new Error(NOT_CONNECTED)
    if (err.code === 'rule_locked_by_org') {
      throw new Error('Your organization has locked that alert setting, so it was not changed. Nothing else was changed either. Ask your StateGov admin.')
    }
    if (err.code === 'stale') {
      throw new Error('These alert settings changed since they were read. Read them again with alerts_settings_get, then retry.')
    }
    if (err.code === 'feature_not_entitled' || err.code === 'not_entitled' || err.status === 402) {
      throw new Error('That alert channel is not on this StateGov plan. Nothing was changed.')
    }
  }
  throw err
}

async function readPolicy(actor: { userId: string; orgId: string | null }, signal?: AbortSignal): Promise<AlertPolicy> {
  return platformServiceFetch<AlertPolicy>(actor.userId, '/api/service/alert-policy', { signal, actingOrgId: actor.orgId }, 'alert settings').catch(policyFailure)
}

async function readLists(actor: { userId: string; orgId: string | null }, signal?: AbortSignal): Promise<Array<GroupWithAlerts>> {
  const groups = await readAllFollowGroups(actor, signal)
  return groups.filter((g): g is GroupWithAlerts => isWatchListGroup(g))
}

/* ── Output ───────────────────────────────────────────────────────────────── */

function listAlertsOut(g: GroupWithAlerts, inOrg: boolean) {
  const a = g.alerts
  const scope = listScopeLabel(g, inOrg)
  return {
    watch_list_id: g.id,
    name: g.label?.trim() || 'Untitled list',
    ...(scope ? { scope } : {}),
    // No saved setting means every update.
    alerts: a ? { mode: a.mode, stages: a.stages, campuses: a.campuses } : { mode: 'all', stages: [], campuses: [] },
  }
}

export function policyOut(p: AlertPolicy) {
  const preset = matchingPreset(p.rules)
  return {
    workspace: p.tenant_key ? 'organization' : 'personal',
    cadence_preset: preset ? PRESET_LABELS[preset] : 'Custom',
    cadence_preset_key: preset,
    status: p.status,
    rules: Object.fromEntries(
      ALERT_CATEGORIES.map((cat) => [
        cat,
        Object.fromEntries(
          ALERT_CHANNELS.map((ch) => {
            const c = p.rules?.[cat]?.[ch]
            return [ch, c ? { cadence: c.cadence, locked: c.locked, delivers: c.deliverable, blocked_reason: c.blocked_reason, from: c.source } : null]
          }),
        ),
      ]),
    ),
    digest_schedule: p.digest_schedule ?? null,
    channels: Object.fromEntries(
      ALERT_CHANNELS.map((ch) => {
        const r = p.channels?.[ch]
        return [ch, r ? { ready: r.ready, blocked_reason: r.blocked_reason } : null]
      }),
    ),
    locked_by_org: p.locked_count ?? 0,
    revision: p.revision,
  }
}

/**
 * The person's own alert policy, at platform-api's own path for it, and each
 * watch list's alert setting. The caller's own records, never another person's.
 */
function alertCites(data: unknown): Array<McpProvenanceEntry> {
  const lists = (data as { watch_lists?: Array<{ watch_list_id: string; scope?: string }> }).watch_lists ?? []
  return [
    cited('alert_policy', 'account_setting', substratePath('platform', '/api/me/alert-policy')),
    ...lists.map((l) =>
      cited(
        `watch_list_alerts:${l.watch_list_id}`,
        'account_setting',
        substratePath('platform', `/api/follows/groups/${encodeURIComponent(l.watch_list_id)}/alerts${l.scope === 'team' ? '?scope=org' : ''}`),
      ),
    ),
  ]
}

const OPTIONS = {
  presets: ALERT_PRESETS.map((k) => ({ key: k, label: PRESET_LABELS[k] })),
  categories: ALERT_CATEGORIES.map((k) => ({ key: k, label: CATEGORY_LABELS[k] })),
  channels: ALERT_CHANNELS.map((k) => ({ key: k, cadences: CHANNEL_CADENCES[k] })),
  watch_list_modes: LIST_ALERT_MODES,
  watch_list_stages: LIST_ALERT_STAGES,
}

async function snapshot(actor: { userId: string; orgId: string | null }, signal?: AbortSignal) {
  const [policy, lists] = await Promise.all([
    readPolicy(actor, signal),
    readLists(actor, signal).then(
      (groups) => ({ ok: true as const, groups }),
      (err: unknown) => ({ ok: false as const, reason: err instanceof Error ? err.message : 'Watch lists could not be read.' }),
    ),
  ])
  const inOrg = hasActingOrg(actor.orgId)
  return {
    ...policyOut(policy),
    watch_lists: lists.ok ? lists.groups.map((g) => listAlertsOut(g, inOrg)) : [],
    ...(lists.ok ? {} : { watch_lists_unavailable: lists.reason }),
    options: OPTIONS,
  }
}

/* ── Update planning ──────────────────────────────────────────────────────── */

type RulePatch = Partial<Record<Category, Partial<Record<Channel, Cadence | null>>>>

export interface AlertsUpdatePlan {
  policyPatch: Record<string, unknown> | null
  lists: Array<{ id: string; mode: ListAlerts['mode']; stages: Array<string> }>
}

/** Turn the tool's arguments into one policy patch and a list of watch list writes, checked first. */
export function planAlertsUpdate(a: Record<string, unknown>): AlertsUpdatePlan {
  const rules: RulePatch = {}
  const channels = (a.channels ?? {}) as Partial<Record<Channel, Cadence>>
  for (const [ch, cadence] of Object.entries(channels) as Array<[Channel, Cadence]>) {
    if (cadence === undefined) continue
    if (!CHANNEL_CADENCES[ch]?.includes(cadence)) {
      throw new Error(`The ${ch} channel can be ${CHANNEL_CADENCES[ch].join(' or ')}, not ${cadence}.`)
    }
    for (const cat of ALERT_CATEGORIES) (rules[cat] ??= {})[ch] = cadence
  }
  const cells = (a.rules ?? {}) as RulePatch
  for (const [cat, row] of Object.entries(cells) as Array<[Category, Partial<Record<Channel, Cadence | null>>]>) {
    for (const [ch, cadence] of Object.entries(row ?? {}) as Array<[Channel, Cadence | null]>) {
      if (cadence === undefined) continue
      if (cadence !== null && !CHANNEL_CADENCES[ch]?.includes(cadence)) {
        throw new Error(`The ${ch} channel can be ${CHANNEL_CADENCES[ch].join(' or ')}, not ${cadence}.`)
      }
      ;(rules[cat] ??= {})[ch] = cadence
    }
  }

  const patch: Record<string, unknown> = {}
  if (a.reset === true) patch.reset = true
  if (a.preset !== undefined) patch.preset = a.preset
  if (Object.keys(rules).length > 0) patch.rules = rules
  if (a.digest_schedule !== undefined) patch.digest_schedule = a.digest_schedule
  const hasPolicy = Object.keys(patch).length > 0
  if (hasPolicy && a.revision !== undefined) patch.revision = a.revision

  const lists = ((a.watch_lists ?? []) as Array<{ watch_list_id: string; mode: ListAlerts['mode']; stages?: Array<string> }>).map((w) => {
    if (typeof w.watch_list_id !== 'string' || !WATCH_LIST_ID_RE.test(w.watch_list_id)) {
      throw new Error('watch_list_id must be a watch list id from alerts_settings_get, like my-abc123.')
    }
    const stages = w.mode === 'stages' ? [...new Set(w.stages ?? [])] : []
    if (w.mode === 'stages' && stages.length === 0) throw new Error(`Choose at least one stage for watch list ${w.watch_list_id}, or set its mode to off.`)
    if (w.mode !== 'stages' && (w.stages?.length ?? 0) > 0) throw new Error(`Stages only apply with mode "stages" (watch list ${w.watch_list_id}).`)
    return { id: w.watch_list_id, mode: w.mode, stages }
  })
  if (new Set(lists.map((l) => l.id)).size !== lists.length) throw new Error('Name each watch list once.')

  if (!hasPolicy && lists.length === 0) {
    throw new Error('Nothing to change. Give a preset, channels, rules, digest_schedule, reset, or watch_lists.')
  }
  return { policyPatch: hasPolicy ? patch : null, lists }
}

/* ── The tools ────────────────────────────────────────────────────────────── */

const cadence = z.enum(ALERT_CADENCES)
const channelCadences = z
  .object({ in_app: cadence.optional(), email: cadence.optional(), sms: cadence.optional(), push: cadence.optional() })
  .strict()

export const ALERT_TOOL_DEFS: ReadonlyArray<ToolDef> = [
  {
    name: 'alerts_settings_get',
    scope: 'firm',
    title: 'Read my StateGov alert settings',
    description:
      'How StateGov alerts this person: which cadence preset their settings match (Session Live, Daily Brief, ' +
      'Quiet, or Custom), every category (agendas, hearings, bill movement, amendments, documents, watchlist ' +
      'topics, team) on every channel (in-app, email, text, push) as off, immediate or digest, which cells their ' +
      'organization locked, whether each channel can deliver (a verified phone, a push device), the digest ' +
      'schedule, and each watch list\'s own alert setting. The same settings StateGov One shows under Alerts. ' +
      'Use the revision with alerts_settings_update. Needs a personal key or your own sign-in.',
    inputSchema: {},
    run: async (_a, signal, ctx) => snapshot(person(ctx), signal),
    provenance: alertCites,
  },
  {
    name: 'alerts_settings_update',
    scope: 'firm',
    writes: true,
    destructive: true,
    title: 'Change my StateGov alert settings',
    description:
      'THIS CHANGES HOW STATEGOV ALERTS THIS PERSON, the same as changing it under Alerts in StateGov One. Only call it ' +
      'when the person asked for this change. Everything is optional; give at least one: ' +
      'preset (session_live = Session Live, daily_brief = Daily Brief, quiet = Quiet; writes every cell the ' +
      'organization did not lock); channels (one cadence for a whole channel across every category, e.g. ' +
      '{"sms":"off"}; in_app is off or immediate, the rest off, immediate or digest); rules (single cells, ' +
      '{"hearings":{"push":"immediate"}}; null puts a cell back to the inherited default); digest_schedule ' +
      '(frequency hourly|twice_daily|daily|weekly, times, weekday, timezone, quiet_hours); reset (back to the ' +
      'defaults); watch_lists (per list: mode all, stages or off, with stages from hearing, amended, ' +
      'floor_vote, final, new_filing). Order applied: reset, preset, channels, rules. Cells the organization ' +
      'locked are refused whole. Pass revision from alerts_settings_get to avoid overwriting a change made ' +
      'meanwhile. Returns the settings after the change. Needs a personal key or your own sign-in.',
    inputSchema: {
      preset: z.enum(ALERT_PRESETS).optional().describe('session_live (Session Live), daily_brief (Daily Brief) or quiet (Quiet)'),
      channels: channelCadences.optional().describe('One cadence per channel, applied to every category on that channel'),
      rules: z
        .record(z.enum(ALERT_CATEGORIES), z.record(z.enum(ALERT_CHANNELS), cadence.nullable()))
        .optional()
        .describe('Single cells: {category: {channel: cadence or null}}'),
      digest_schedule: z
        .object({
          frequency: z.enum(['hourly', 'twice_daily', 'daily', 'weekly']).optional(),
          times: z.array(z.string().regex(/^\d{2}:\d{2}$/, 'HH:MM')).max(4).optional(),
          weekday: z.number().int().min(0).max(6).optional(),
          timezone: z.string().min(1).max(64).optional(),
          quiet_hours: z
            .object({
              enabled: z.boolean(),
              start: z.string().regex(/^\d{2}:\d{2}$/, 'HH:MM'),
              end: z.string().regex(/^\d{2}:\d{2}$/, 'HH:MM'),
            })
            .optional(),
        })
        .strict()
        .nullable()
        .optional()
        .describe('Digest timing; null goes back to the inherited schedule'),
      reset: z.boolean().optional().describe('True to drop this person\'s own choices and go back to the defaults'),
      watch_lists: z
        .array(
          z
            .object({
              watch_list_id: z.string().regex(WATCH_LIST_ID_RE, 'a watch list id').describe('From alerts_settings_get or list_watch_lists'),
              mode: z.enum(LIST_ALERT_MODES).describe('all (every update), stages (only the chosen stages), or off'),
              stages: z.array(z.enum(LIST_ALERT_STAGES)).max(LIST_ALERT_STAGES.length).optional().describe('With mode stages'),
            })
            .strict(),
        )
        .max(50)
        .optional()
        .describe('Per watch list alert overrides'),
      revision: z.number().int().min(0).optional().describe('The revision alerts_settings_get returned'),
    },
    run: async (a, signal, ctx) => {
      const actor = person(ctx)
      const plan = planAlertsUpdate(a)
      // Check every named list first, so an unknown list changes nothing at all.
      let known: Map<string, GroupWithAlerts> | null = null
      if (plan.lists.length > 0) {
        known = new Map((await readLists(actor, signal)).map((g) => [g.id, g]))
        const missing = plan.lists.filter((l) => !known!.has(l.id)).map((l) => l.id)
        if (missing.length > 0) throw new Error(`No watch list of yours has the id ${missing.join(', ')}. Read them with alerts_settings_get.`)
      }
      if (plan.policyPatch) {
        await platformServiceFetch(actor.userId, '/api/service/alert-policy', {
          method: 'PATCH',
          body: plan.policyPatch,
          signal,
          actingOrgId: actor.orgId,
        }, 'alert settings').catch(policyFailure)
      }
      const listsChanged: Array<string> = []
      for (const l of plan.lists) {
        // Keep campus filters the person set in the app; this tool does not edit them.
        const targetGroup = known!.get(l.id)!
        const current = targetGroup.alerts
        const keepCampuses = l.mode !== 'off' ? (current?.campuses ?? []) : []
        await followsFetch(actor.userId, `/groups/${encodeURIComponent(l.id)}/alerts`, {
          method: 'PUT',
          body: { mode: l.mode, stages: l.stages, campuses: keepCampuses, excluded: keepCampuses.length ? (current?.excluded ?? []) : [] },
          signal,
          actingOrgId: actor.orgId,
          ...(targetGroup.ownerScope === 'org' ? { scope: 'org' as const } : {}),
        }).catch((err: unknown) => {
          if (err instanceof FollowsApiError && (err.status === 404 || err.status === 405)) {
            throw new Error(
              `${listsChanged.length || plan.policyPatch ? 'The other changes were saved, but w' : 'W'}atch list alert settings are not connected to this AI server yet. Tell your StateGov contact.`,
            )
          }
          throw err
        })
        listsChanged.push(l.id)
      }
      return {
        changed: {
          policy: plan.policyPatch ? Object.keys(plan.policyPatch).filter((k) => k !== 'revision') : [],
          watch_lists: listsChanged,
        },
        ...(await snapshot(actor, signal)),
      }
    },
    provenance: alertCites,
  },
]
