/**
 * Shared watch-list discovery and scope resolution for MCP tools.
 *
 * Mirrors StateGov One's `app/core/sync.js` (`isList`, `groupsNow`):
 * - Watch list group ids are `my-*`, `priv-*` (private list created in an org),
 *   `list-*` (promoted from private to team), or carried-over legacy UUIDs.
 *   System groups (`sg1-follows`, `sg1-follows-major`, `sg1-alert-marks`,
 *   `sg1-feedback`, `sg1-rpt-*`) are never treated as watch lists.
 * - Solo accounts (`!orgId`) read `scope=user`.
 * - Organization accounts (`orgId` set) read both `scope=org` (Team lists,
 *   filtered by platform-api's `visible_lists()` for scoped viewers) and
 *   `scope=user` (Private lists + personal Following). When an id exists in
 *   both, the Team list wins, matching `app/core/sync.js`.
 */
import {
  followsFetch,
  type FollowGroup,
  type FollowsScope,
  type FollowsSnapshot,
} from '../server/stateleg-follows'

export const FOLLOWING_GROUP = 'sg1-follows'
export const FOLLOWING_MAJOR_GROUP = 'sg1-follows-major'

/**
 * Watch list group ids recognized by StateGov One (`app/core/sync.js`).
 * No dots or slashes, so `.` and `..` can never reach a path segment.
 */
export const WATCH_LIST_ID_RE =
  /^(?:(?:my|priv|list)-[A-Za-z0-9_-]{1,95}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/

export function isWatchListId(id: string | null | undefined): id is string {
  return typeof id === 'string' && WATCH_LIST_ID_RE.test(id)
}

export function isWatchListGroup(g: FollowGroup | null | undefined): g is FollowGroup {
  return !!g && isWatchListId(g.id)
}

export function isFollowingGroup(g: FollowGroup | null | undefined): boolean {
  return !!g && (g.id === FOLLOWING_GROUP || g.id === FOLLOWING_MAJOR_GROUP)
}

export type WatchListScopeLabel = 'team' | 'private'

export interface FollowsActor {
  userId: string
  orgId?: string | null
}

export interface ScopedFollowGroup extends FollowGroup {
  /** Which owner holds this group in platform-api: `'org'` (Team) or `'user'` (Private/personal/Following). */
  ownerScope: FollowsScope
}

export function hasActingOrg(orgId: string | null | undefined): boolean {
  return typeof orgId === 'string' && orgId.trim().length > 0
}

export function listScopeLabel(g: ScopedFollowGroup, inOrg: boolean): WatchListScopeLabel | undefined {
  if (!inOrg) return undefined
  return g.ownerScope === 'org' ? 'team' : 'private'
}

/**
 * Read every follow group visible to this principal:
 * - Solo (`!actor.orgId`): `GET /api/service/follows` (`scope=user`).
 * - Org (`actor.orgId` set): `GET /api/service/follows?scope=org` (Team lists)
 *   plus `GET /api/service/follows` (Private lists and personal Following),
 *   merged with Team taking precedence on id collision (`app/core/sync.js`).
 */
export async function readAllFollowGroups(
  actor: FollowsActor,
  signal?: AbortSignal,
): Promise<Array<ScopedFollowGroup>> {
  if (!hasActingOrg(actor.orgId)) {
    const snap = await followsFetch<FollowsSnapshot>(actor.userId, '', {
      signal,
      actingOrgId: actor.orgId,
    })
    const groups = Array.isArray(snap?.groups) ? snap.groups : []
    return groups.map((g) => ({ ...g, ownerScope: 'user' as const }))
  }

  const [userSnap, orgSnap] = await Promise.all([
    followsFetch<FollowsSnapshot>(actor.userId, '', {
      signal,
      actingOrgId: actor.orgId,
    }),
    followsFetch<FollowsSnapshot>(actor.userId, '', {
      signal,
      actingOrgId: actor.orgId,
      scope: 'org',
    }),
  ])

  const userGroups = Array.isArray(userSnap?.groups) ? userSnap.groups : []
  const orgGroups = Array.isArray(orgSnap?.groups) ? orgSnap.groups : []

  const team: Array<ScopedFollowGroup> = orgGroups
    .filter(isWatchListGroup)
    .map((g) => ({ ...g, ownerScope: 'org' as const }))
  const teamIds = new Set(team.map((g) => g.id))

  const priv: Array<ScopedFollowGroup> = userGroups
    .filter((g) => isWatchListGroup(g) && !teamIds.has(g.id))
    .map((g) => ({ ...g, ownerScope: 'user' as const }))

  const following: Array<ScopedFollowGroup> = userGroups
    .filter(isFollowingGroup)
    .map((g) => ({ ...g, ownerScope: 'user' as const }))

  return [...team, ...priv, ...following]
}
