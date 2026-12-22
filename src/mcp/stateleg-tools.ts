/**
 * StateLeg MCP tool surface — the on-demand tools the Hermes AGENT calls to
 * pull real, cited Arkansas legislative data. This is now the agent's ONLY
 * substrate path: it RETIRED the brittle rig-side intent-injection (the former
 * `stategov-transcript-context.ts`, deleted in the P5 cut) that guessed a
 * transcript excerpt to inject — instead the model decides which tool to call.
 *
 * Everything here is READ-ONLY. Almost all of it is over PUBLIC substrate
 * endpoints (no auth, no tenant secrets). The lone exception is
 * `get_recent_changes`, which reads the tenant's OWN canonical alert outbox
 * (/me/diff-events) and so needs a per-tenant token (STATELEG_ME_TOKEN); it
 * degrades honestly to "not connected" when that token isn't provisioned.
 * Two thin clients back the public tools:
 *   - platform-api (`stateleg-api.ts`)   — bills, votes, legislators, hearings
 *   - media-api    (`stateleg-media-api.ts`) — recorded hearings + transcripts
 * and the authed reader (`stateleg-me-api.ts`) backs get_recent_changes.
 *
 * ⚠️ Two distinct "hearing" concepts with INDEPENDENT id schemes:
 *   - platform "scheduled meetings" (upcoming, with agendas)  → meeting_id
 *   - media "recorded hearings" (with transcripts)            → hearing_id
 * They are linked only by `platform_scheduled_meeting_id`. A media hearing_id
 * will 404 against a platform meeting endpoint and vice-versa.
 *
 * Trust + neutrality (P0 adoption gate): segment-returning tools publish
 * timestamped VERBATIM text and no speaker identity at all (attribution is
 * hearing-level, never turn-level — server 3.0.0); the legislator tools return
 * RAW cited facts and never rank, score, or characterize a member's record.
 */

import { demoAllows } from './demo-policy'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { intentField, registerFeedback, resultDiagnostic, resultSignal, type FeedbackSink, type Quality } from './quality'

import type { BillDiffUnavailableReason } from '../server/stateleg-api'
import {
  INVALID_BILL_REF_MESSAGE,
  StatelegHttpError,
  canonicalBillRef,
  billDiffPath,
  billIsHidden,
  billPath,
  getBillDiff,
  getBillVotes,
  getCommitteeAgendaChanges,
  getCommitteeMembers,
  getHearing,
  getLegislator,
  getLegislatorVotes,
  hiddenBillRefs,
  isAvailableBillDiff,
  isBillRef,
  listAnomalies,
  listHearings,
  listLegislators,
  resolveCommitteeAlias,
  statelegBase,
} from '../server/stateleg-api'
import {
  isLikelyNonOfficialHearing,
  listAllMediaHearings,
  listMediaHearings,
  resolveHearingTranscript,
  searchTranscripts,
  transcriptReady
} from '../server/stateleg-media-api'
import { firmFeedConfigured, listFirmChanges } from '../server/stateleg-firm-feed'
import { listDiffEvents } from '../server/stateleg-me-api'
// The campaign-finance substrate (the `money` scope, story 3.2). Two modules, one
// read path: the Arkansas Watch client fetches, and `stategov-money.ts` is pure
// shaping/filtering with no network of its own — the same pair the app's own
// `/api/stategov/money-filer` route composes, so the tool and the product surface
// answer from one ledger engine instead of two.
import {
  getEntityGroup,
  getFiler,
  rollupByYear,
  searchEntityGroups,
  searchFilers,
  topFilers,
} from '../server/arkansas-watch-api'
import { filterDonors, filterReceipts } from '../server/stategov-money'
// `.js` suffix to match the other cross-directory import into mcp-commerce
// (stateleg-mcp-handler.ts:25) — one convention for that directory. The repo
// resolves with `moduleResolution: bundler`, so both forms work today; the
// suffixed form is the one that would still resolve under NodeNext.
import { isMcpScope } from '../server/mcp-commerce/scopes.js'
// Both dependency-free like scopes.ts, so the gate can run inside the esbuild
// mcp bundle without dragging the DB layer in. The DB side of a rejection
// arrives as the injected `onScopeRejected` callback instead.
import {
  MCP_UNAVAILABLE_RETRY_SECONDS,
  mcpErrorEnvelope,
} from '../server/mcp-commerce/errors.js'
import { tierAllowsScope } from '../server/mcp-commerce/tiers.js'
// The AD-9 provenance contract. Dependency-free like `scopes.ts`, for the same
// reason: this module is bundled by esbuild into the standalone mcp binary.
import {
  assertProvenanceEntries,
  cited,
  citedTranscript,
  isAbsoluteHttpUrl,
  preferUrl,
  substratePath,
  unavailable,
  urlLocator,
} from './provenance'
import type {
  McpLocator,
  McpPlainSourceType,
  McpProvenanceEntry,
} from './provenance'
import type {
  WatchEntityGroupDetail,
  WatchFilerDetail,
} from '../server/arkansas-watch-api'
import type {
  LedgerDonor,
  LedgerReceipt,
  LedgerSort,
} from '../server/stategov-money'
import type { McpErrorCode } from '../server/mcp-commerce/errors.js'
import type { McpScope } from '../server/mcp-commerce/scopes.js'
// TYPE-ONLY, and it has to stay that way — but NOT because of the bundle:
// `stateleg-mcp.ts` pulls in `stateleg-mcp-handler.ts`, which imports
// `rate-limit.ts`, so drizzle and the DB client are in the esbuild output
// regardless. The reason is this module's own contract: it must register and
// run tools with NO database at all (an unauthenticated single-tenant deploy
// has no credential to key a window on, and the unit suite runs without
// pglite). The runtime half arrives as the injected `onCheckRateLimit`
// callback below, exactly like `onScopeRejected`.
import type { McpRateLimitDecision } from '../server/mcp-commerce/rate-limit.js'
import type {
  HearingTranscript,
  IngestStatus,
  MediaHearingSummary,
  TranscriptSearchHit,
  TranscriptSegment,
} from '../server/stateleg-media-api';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { FIRM_TOOL_DEFS, stripInternal } from './firm-tools'
import { ALERT_TOOL_DEFS } from './alert-tools'
import { MEMBER_TOOL_DEFS } from './member-tools'
import { PULSE_TOOL_DEF } from './pulse-tool'
import { WORKFLOW_TOOL_DEFS, normalizeSession } from './workflow-tools'
import { getVisibleBill, listVisibleBills, readVisibleBillRoute } from './bill-visibility'

/**
 * The MCP SERVER's own version, advertised on `initialize`. Independent of the
 * app's `package.json` version — this one describes the WIRE CONTRACT a client
 * codes against, and nothing else.
 *
 * 2.0.0 is a deliberate MAJOR bump: the AD-9 provenance envelope changed the
 * shape of every successful tool result from the bare tool object to
 * `{ result, provenance }`. A client that parsed `content[0].text` and read
 * fields off the top level breaks, so the version has to say so. Migration is
 * documented in `docs/stateleg-mcp-clients.md` — the old top-level object is
 * now `payload.result`.
 *
 * 2.1.0 is the MINOR bump for the money scope (story 3.2): two new
 * `MCP_SOURCE_TYPES` members (`money_filer`, `money_donor`) and a third
 * `substrate_path` system (`watch`) now appear in provenance entries. Additive in
 * shape, but NOT invisible — a client that validates those values against a pinned
 * list, or switches exhaustively on them, rejects a valid money citation until it
 * updates. A version bump is the only signal it has to notice, so growing either
 * frozen taxonomy bumps this number.
 *
 * 2.2.0 is the MINOR bump for the calendars re-scope (story 3.4):
 * `get_committee_agenda_changes` moved from `changes` to `calendars`, so the
 * `scope` a free credential reads out of its `scope_not_in_tier` refusal — and
 * the scope this tool's usage is attributed to — changed VALUE without changing
 * SHAPE. No tier gained or lost reach (both scopes are Builder-only), but a
 * client that keys entitlements or refusal handling on the scope STRING sees a
 * rename, and a rename with no version to key off is a silent break. Re-scoping
 * a tool bumps this number for the same reason growing a taxonomy does.
 *
 * 2.3.0 is the MINOR bump for the normalized-ingestion tool (story 3.5):
 * `get_hearing_ingestion_shape` joins the registry under the existing `changes`
 * scope. Purely ADDITIVE — no existing tool's arguments, result shape, scope or
 * provenance changed, and the taxonomy did not grow — so nothing breaks by
 * standing still. It still gets a number, because "which tools does this server
 * serve" is the one thing a pinned client cannot discover retroactively: a
 * caller that hard-codes its tool list needs a version to key the new surface
 * off rather than diffing `tools/list` and guessing when it appeared.
 *
 * 3.0.0 is a deliberate MAJOR bump: transcript output no longer names the
 * speaker (story 3.6). Speaker attribution is HEARING-LEVEL, never turn-level —
 * structured data proves who held an office or was scheduled to appear, never
 * who spoke in a given turn — so three things changed at once, and all three
 * break a client that read them. (1) `get_hearing_transcript` segments and
 * `search_transcripts` hits dropped `legislator_id`, `legislator_name`,
 * `external_speaker_id`, `speaker_display_name`, `confidence` and
 * `source_method`; the opaque `diarization_label` voice-cluster tag is the only
 * speaker boundary that remains, and it is a boundary, not a name. (2) The AI
 * hearing recap is WITHHELD from the wire — `summary` on a transcript is now
 * `{ available: false, reason }` and the `summary` / `summary_model` /
 * `summary_generated_at` trio is gone from `list_recent_hearings` rows —
 * because the recap is generated from a speaker-attributed rendering and names
 * speakers in prose, which is the same unprovable claim in a form no field
 * projection can filter. (3) `get_legislator_quotes` is RETIRED: it stays
 * registered, in the `transcripts` scope, with its input schema and its
 * `{ result, provenance }` envelope intact, and answers every call with
 * `{ available: false, reason }` without touching the substrate. Verbatim
 * timestamped text (`text`, `start_ms`, `end_ms`, `idx`, `words`) is unchanged,
 * and a new `hearing_header: { available: false, reason }` states plainly that
 * the chair / presenting-sponsor header is deferred rather than inferred.
 *
 * 3.1.0 is the MINOR bump for the firm workspace and The Square
 * (`firm-tools.ts`): fourteen tools join under a new Builder-only `firm` scope
 * (StateGov Count, StateGov Clips) and `commodity` (The Square's public local government
 * records). The provenance taxonomy grows by six source types (`whip_count`,
 * `whip_note`, `clip`, `local_body`, `local_meeting`, `local_item`) and two
 * substrate systems (`whip`, `clip`), which a client validating against a pinned
 * list has to notice. Four of the new tools are the first that WRITE (a whip
 * position, a team note, an assignment, a clip); each says so first in its
 * description and is announced with `readOnlyHint: false`. Nothing an existing
 * tool returns changed.
 *
 * 3.3.0 is the MINOR bump for a member's own StateGov (`member-tools.ts`): seven
 * tools join, all reached only by a credential tied to a person. Five read and
 * change that person's own watch lists and follows (`list_watch_lists`,
 * `create_watch_list`, `add_to_watch_list`, `remove_from_watch_list`,
 * `follow_committee`) through platform-api's service path as that person, and
 * the four that change something say so first and are announced with
 * `readOnlyHint: false`. `what_happened_for_me` returns the verbatim,
 * timestamped transcript lines and agenda items that touch what the person
 * follows; `suggest_clip_moments` suggests moments to clip and creates nothing.
 * No taxonomy changed and nothing an existing tool returns changed.
 */
/*
 * 3.4.0 is the additive MINOR for provisional transcripts: `IngestStatus` gains
 * 'provisional', and hearing rows, transcripts and the ingestion shape carry
 * `transcript_provisional` (omitted when the media API does not report it). A
 * provisional transcript also carries `provisional`, the note a client relays.
 * Nothing an existing field returns changed.
 */
/*
 * 3.5.0 is the additive MINOR for desktop polling: `get_today_pulse`
 * (`pulse-tool.ts`) joins under `commodity`, one call returning upcoming
 * hearings, recent recorded hearings, firm changes since a watermark and the
 * person's watch lists. Each section checks the scope of the tool that already
 * serves that data, so no tier reaches anything new. Every read-only tool is now
 * also announced with `destructiveHint: false` and `idempotentHint: true`, and
 * public and firm GET reads go through a short-TTL read cache
 * (`src/server/read-cache.ts`). Nothing an existing tool returns changed.
 */
/*
 * 3.6.0 is the additive MINOR for three workflows buyers asked for by name
 * (`workflow-tools.ts`): `get_watched_agenda` (`firm`, also checks `calendars`)
 * finds upcoming Arkansas meetings whose agenda carries a bill on the person's
 * own list, `get_watchlist_amendments` (`firm`, also checks `commodity`) finds
 * amendments filed on watched bills since a date, and
 * `get_bill_statutory_context` (`amendments`, also checks `commodity`) sets the
 * current Arkansas Code beside a bill's proposed text. Each checks every scope
 * whose data it reads before any read, so no tier reaches anything new. Four
 * built-in prompts join them. Nothing an existing tool returns changed.
 */
/*
 * 3.7.0 is the MINOR for creative clipping and alert settings (W106C):
 *   - The five `clip_*` tools move from `firm` to a new `clips` scope (Pro and
 *     up through `builder`, so no Builder caller loses anything), and work for
 *     a solo Pro person with no firm through clip-api's personal service actor.
 *   - `clip_moments_mine`, `clip_moment_verdict`, `clip_moments_settings`,
 *     `clip_download_url`, `clip_list`, `clip_delete` and `clip_publish` join;
 *     `clip_create` gains 4x5, caption styles (bold, l3, clean, off), every
 *     theme, nameplate and speaker_name, caption word edits, zoom and pan; and
 *     `clip_get` returns a 15-minute signed `download_url`.
 *   - `alerts_settings_get` and `alerts_settings_update` (`firm`, the person's
 *     own settings, `alert-tools.ts`).
 *   - `search_bills` and `get_bill` never surface a bill an operator hid.
 */
export const SERVER_INFO = { name: 'stateleg', version: '3.8.0' } as const

/**
 * Server-level `instructions` (MCP `ServerOptions`), read by the calling model
 * once at `initialize` rather than repeated in all 25 tool descriptions.
 *
 * It states the envelope ONCE. Without it every `description` would have to
 * re-explain that "the result" now sits under `result`, which is both noise and
 * one chance per tool to drift out of sync with the single choke point that
 * actually builds the envelope.
 */
export const SERVER_INSTRUCTIONS =
  'Every successful tool result is a JSON object with exactly two top-level ' +
  'keys: `result` — the tool\'s own data, which is what each tool description ' +
  'below describes — and `provenance` — an array of the source records that ' +
  'data came from. Read tool output from `result`, and cite from `provenance`. ' +
  'A provenance entry carries `source_id`, `source_type`, and either a ' +
  '`locator` ({kind:"url"} is a real public link taken verbatim off the source ' +
  'record and safe to show a human; {kind:"substrate_path"} is a stable ' +
  'internal record reference, NOT a link to hand out) or, when nothing is ' +
  'citable, `locator: null` with `provenance_status:"unavailable"` and a ' +
  'reason. Never present a substrate_path as a URL and never invent one. A ' +
  'refused or failed call does NOT carry this envelope. Inside `result`, ' +
  'ABSENCE is always an object, never a bare null or zero: a tool may report ' +
  'either a whole result or an individual field as `{ available: false, reason ' +
  '}`, meaning the substrate did not supply it. Check `available` before ' +
  'reading such a field — the object itself is truthy, so a plain truth test ' +
  'would read "unknown" as a value — and repeat the reason rather than ' +
  'answering as if the field were false, empty or zero. A few tools CHANGE ' +
  'data: the firm\'s shared data in StateGov Count or StateGov Clips, or the person\'s own ' +
  'watch lists and follows; each says so first in its description. Call one ' +
  'only when the person asked for that exact change.'

/**
 * Per-REQUEST execution context, resolved fresh for each MCP call. Tenant
 * identity rides with the request — NOT the process — so the same server works
 * whether it's one container per tenant, a shared multi-tenant process, or
 * serverless. The transport fills `meToken` from the inbound request (a
 * per-tenant header); a tool may still fall back to a process env for the
 * simple single-tenant deployment.
 */
export interface StatelegToolContext {
  /** Only set by the authenticated transport for a sample workspace. */
  demo?: boolean
  /**
   * The FIRM whose change feed `get_recent_changes` reads: the app tenant id
   * linked to the caller's subscription (`McpPrincipal.tenantId`), or
   * `org:<clerk org id>` for a per-person credential. Set ONLY
   * from the server-resolved principal, never from a header or a tool
   * argument, because it is the whole tenant boundary for that tool.
   */
  firmKey?: string
  privateFeedDenied?: boolean
  /**
   * Names for the firm's watch lists, keyed by id. Injected so this module
   * stays DB-free; the transport scopes the lookup to `firmKey`'s tenant.
   * Absent or failing means events carry no list name.
   */
  watchlistNames?: (ids: ReadonlyArray<string>) => Promise<ReadonlyMap<string, string>>
  /** Legacy per-USER token for /me/diff-events, used only when no firm is linked. */
  meToken?: string
  /**
   * The Clerk org and user the credential belongs to (`McpPrincipal`), for the
   * Whip and Clip tools (`firm-tools.ts`), which act in those apps as this
   * person. Set ONLY from the server-resolved principal. No org means no firm
   * data; an org without a user can read but not write.
   */
  clerkOrgId?: string
  clerkUserId?: string
  /**
   * The caller's SERVER-RESOLVED tier (`McpPrincipal.tier`), for the scope gate.
   * Absent means no scopes: the gate fails closed, so a context built without
   * one reaches nothing.
   */
  tier?: string
  /**
   * Called when the gate refuses a call, before the envelope is returned.
   * Injected so this module can stay DB-free — the transport is the only layer
   * that knows both the principal and the database (AD-8's metering link).
   */
  onScopeRejected?: (info: { tool: string; scope: McpScope }) => void | Promise<void>
  /**
   * Link 4 of AD-8: consume one call from the caller's durable window.
   *
   * Injected for the same reason `onScopeRejected` is — the counter lives in
   * Postgres and this module holds no DB handle. ABSENT MEANS ALLOWED, so an
   * unauthenticated single-tenant deploy (no principal, no credential to key a
   * window on) keeps working; the commercial endpoint always supplies it, and
   * a caller who reached a tool there has already been authenticated.
   */
  onCheckRateLimit?: (info: {
    tool: string
    scope: McpScope
  }) => Promise<McpRateLimitDecision>
  /**
   * Link 6 of AD-8, the settled path: the call got past both gates and `def.run`
   * has finished, one way or the other.
   *
   * Injected for the same reason the two callbacks above are — this module holds
   * no DB handle, and the transport is the only layer that knows both the
   * principal and the database. ABSENT MEANS NOT METERED, so a single-tenant or
   * dev deploy with no principal (and therefore no credential to bill) keeps
   * working; the commercial endpoint always supplies it.
   *
   * The three terminal paths (scope rejection, rate-limit rejection, settled
   * execution) are mutually exclusive, so exactly one usage row is written per
   * authenticated tool call.
   */
  onCallSettled?: (
    info: { tool: string; scope: McpScope; quality?: Quality } & McpSettledOutcome,
  ) => void | Promise<void>
  onFeedback?: FeedbackSink
}

/**
 * How a settled call is metered — the same discriminated union `McpUsageEntry`
 * uses, and for the same reason: `mcp_usage_outcome_ck` rejects a rejection
 * without a code and a success with one, so a mismatch has to fail to COMPILE
 * rather than fail on an insert whose error is swallowed. A loose
 * `errorCode?: McpErrorCode` alongside a free `outcome` would let a caller emit
 * a codeless rejection and force the transport to invent a code to cover it.
 */
export type McpSettledOutcome =
  | { outcome: 'ok'; errorCode?: never }
  | { outcome: 'rejected'; errorCode: McpErrorCode }

/**
 * A tool's runtime contract: zod input shape + a handler returning plain data.
 *
 * `scope` is REQUIRED and typed (AD-7): the commercial gate keys off it, so a
 * tool that forgets to declare one must not compile. It is server-side
 * metadata only — it never reaches an MCP client in `tools/list`.
 *
 * `provenance` is REQUIRED and typed for exactly the same reason (AD-9): a tool
 * that cannot say where its answer came from must not compile, and must not
 * load. Both are declarations, never derivations — nothing infers either from a
 * name, a prefix, or an array position.
 */
export interface ToolDef {
  name: string
  /** Exactly one taxonomy scope. Declared here, never derived from the name. */
  scope: McpScope
  title: string
  description: string
  inputSchema: z.ZodRawShape
  run: (
    args: Record<string, unknown>,
    signal?: AbortSignal,
    ctx?: StatelegToolContext,
  ) => Promise<unknown>
  /**
   * Map this tool's own result to its citations (AD-9/AD-21).
   *
   * Takes `unknown` rather than the tool's result type because the registration
   * choke point holds one heterogeneous list of defs; each extractor narrows
   * its own payload. It takes the RESULT and nothing else — deliberately not
   * the call arguments, because an identifier the caller supplied is not
   * evidence the substrate returned anything, and building a locator out of one
   * is the fabricated-citation failure AD-21 forbids.
   *
   * An empty array is legal only when the result genuinely cites nothing (an
   * empty search). An uncitable RECORD gets an explicit `unavailable` entry.
   */
  provenance: (data: unknown) => ReadonlyArray<McpProvenanceEntry>
  /**
   * True on a tool that changes data: a firm's shared data (a whip position, a
   * note, a clip) or a person's own watch lists and follows. It is announced to the client as `readOnlyHint: false`; every
   * other tool is read-only. Declared, never derived from the name.
   */
  writes?: true
  /**
   * True for removals, overwrites and changes that can expose information publicly.
   * Announced as `destructiveHint: true`; other write tools announce `false`.
   */
  destructive?: true
}

/* ── Provenance extraction ───────────────────────────────────────────────────
 * Everything below the substrate-path table reads FIELDS OFF A RESPONSE. No
 * extractor takes call arguments, and none composes a URL; the only way a
 * `kind: 'url'` locator exists is `preferUrl`/`urlLocator` echoing a string the
 * substrate put in the payload. `src/mcp/__tests__/stateleg-tools.test.ts`
 * proves that by nulling every URL field and asserting no url locator survives.
 */

/**
 * Substrate record paths — the AD-21 fallback when a record has no public URL.
 *
 * Every entry is a path one of the `src/server/stateleg-*.ts` clients calls
 * today (named in the comment), so anything that resolves a citation in this
 * product can resolve these too. Adding a path nothing calls would be inventing
 * an endpoint, which is the same failure as inventing a URL.
 */
const P = {
  /**
   * `getBill` (stateleg-api.ts) — accepts a measure number or the UUID.
   *
   * `qualifier` is the `?session_code=…&jurisdiction=…` string built by
   * `measureRef` off the RECORD. Measure numbers are NOT globally unique:
   * "HB1001" exists in every session and in every state, so an unqualified path
   * resolves to whatever that endpoint's default session/jurisdiction happens
   * to be — i.e. potentially a different bill than the one being cited.
   */
  bill: (billId: string, qualifier = ''): McpLocator =>
    substratePath('platform', `/api/bills/${encodeURIComponent(billId)}${qualifier}`),
  /** `getBillVotes` (stateleg-api.ts). Same qualifier rule as `bill`. */
  billVotes: (billId: string, qualifier = ''): McpLocator =>
    substratePath(
      'platform',
      `/api/bills/${encodeURIComponent(billId)}/votes${qualifier}`,
    ),
  /** `getLegislator` (stateleg-api.ts). */
  legislator: (id: string): McpLocator =>
    substratePath('platform', `/api/legislators/${encodeURIComponent(id)}`),
  /** `getHearing` (stateleg-api.ts) — a platform SCHEDULED meeting. */
  hearing: (id: string): McpLocator =>
    substratePath('platform', `/api/hearings/${encodeURIComponent(id)}`),
  /**
   * `getCommitteeMembers` (stateleg-api.ts). The platform-api has no bare
   * `/api/committees/{id}` read in any client here, and the roster is the
   * committee record our own surfaces resolve, so it is the citable path.
   */
  committee: (id: string): McpLocator =>
    substratePath('platform', `/api/committees/${encodeURIComponent(id)}/members`),
  /** `getCommitteeAgendaChanges` (stateleg-api.ts). */
  committeeAgendaChanges: (id: string): McpLocator =>
    substratePath(
      'platform',
      `/api/committees/${encodeURIComponent(id)}/agenda-changes`,
    ),
  /**
   * `getHearingTranscript` (stateleg-media-api.ts). Media hearings have no
   * standalone record path in any client — the transcript IS the record, which
   * is why an untranscribed recording reports unavailable rather than pointing
   * at an endpoint that would 404.
   */
  mediaTranscript: (hearingId: string): McpLocator =>
    substratePath(
      'media',
      `/api/modules/media/hearings/${encodeURIComponent(hearingId)}/transcript`,
    ),
  /**
   * `getFiler` / `searchFilers` / `topFilers` (arkansas-watch-api.ts) — the
   * disclosure record a filer's totals, donors and receipts all live in.
   *
   * NO `?limit=` here, deliberately. One filer record has ONE locator: the record
   * path is its IDENTITY, while the transaction window a particular tool read is
   * metadata ABOUT that read. Riding the window in the path made the same record
   * look like three different sources (`/api/filers/1`, `…?limit=25`,
   * `…?limit=200`) to any client deduping citations by locator. The window stays
   * disclosed, in the result's `coverage` and aggregate fields where a caller can
   * read it as the caveat it is.
   */
  watchFiler: (filerId: string): McpLocator =>
    substratePath('watch', `/api/filers/${encodeURIComponent(filerId)}`),
  /**
   * `getEntityGroup` (arkansas-watch-api.ts) — one donor identity (the grouped SoS
   * name spellings) and everyone it funds.
   */
  watchEntityGroup: (groupId: string): McpLocator =>
    substratePath('watch', `/api/entity-groups/${encodeURIComponent(groupId)}`),
} as const

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/**
 * Rows off a payload, tolerating a shape the substrate didn't return (an older
 * deploy, a 200 with a null body). Absent list ⇒ empty list, never a throw: an
 * extractor that blew up on a quirk would convert a successful substrate read
 * into a metered failure, which is a worse answer than "nothing to cite".
 */
function recordsAt(data: unknown, key: string): Array<Record<string, unknown>> {
  const rec = asRecord(data)
  const list = rec?.[key]
  return Array.isArray(list)
    ? list.map(asRecord).filter((r): r is Record<string, unknown> => r !== null)
    : []
}

/** Same, for the endpoints that return a bare array (`/api/anomalies`). */
function asRecords(data: unknown): Array<Record<string, unknown>> {
  return Array.isArray(data)
    ? data.map(asRecord).filter((r): r is Record<string, unknown> => r !== null)
    : []
}

function str(rec: Record<string, unknown>, key: string): string | null {
  const v = rec[key]
  return typeof v === 'string' && v.trim() !== '' ? v : null
}

function int(rec: Record<string, unknown>, key: string): number | null {
  const v = rec[key]
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null
}

/**
 * The session a bill-shaped record belongs to, read off the record itself.
 *
 * `BillSummary` / `LegislatorBill` / `AnomalyBillBrief` / `DiffEventBill` carry
 * a flat `session_code`; `BillDetail` additionally nests `session.code`. Both
 * are the record's OWN statement of its session — never the caller's argument.
 */
function sessionOf(rec: Record<string, unknown>): string | null {
  const direct = str(rec, 'session_code')
  if (direct) return direct
  const nested = asRecord(rec.session)
  return nested ? str(nested, 'code') : null
}

/**
 * The `?session_code=…&jurisdiction=…` qualifier for a measure-number path,
 * mirroring `measureQs` in `stateleg-api.ts` exactly (same keys, same order,
 * same "omit when absent" rule) because that is the endpoint these paths point
 * at.
 *
 * Why it matters: measure-number lookups are session- AND jurisdiction-scoped
 * server-side, since bill numbers and session codes both repeat across sessions
 * and states. A bare `/api/bills/HB1001` therefore resolves to the endpoint's
 * DEFAULT session/jurisdiction, which can be a different measure than the one
 * being cited — a citation that silently points at the wrong bill.
 *
 * When the record names no session, the bare path is kept: that is `getBill`'s
 * own default behaviour, so the locator resolves exactly the way the client
 * that returned this record would resolve it. Guessing a session here would be
 * the same fabrication as guessing a URL.
 */
function measureRef(rec: Record<string, unknown> | null): string {
  if (!rec) return ''
  const qs = new URLSearchParams()
  const session = sessionOf(rec)
  if (session) qs.set('session_code', session)
  const jurisdiction = str(rec, 'jurisdiction')
  if (jurisdiction) qs.set('jurisdiction', jurisdiction)
  const s = qs.toString()
  return s ? `?${s}` : ''
}

/**
 * A record path the SUBSTRATE ITSELF handed back (today: the outbox's
 * `platform_bill_api` on a diff-event), turned into a locator.
 *
 * Better evidence than anything we compose: it is the substrate stating where
 * this record lives, rather than us inferring the path from an identifier.
 *
 * The field is typed `string` but is not contractually a path — some deploys
 * return a fully-qualified `https://platform-api…/api/bills/HB1001`. That full
 * URL is INFRA, not a public citation: it is an internal API base a customer
 * cannot open and that changes when the service moves, so emitting it as
 * `kind: 'url'` would sell an internal endpoint as a verifiable public link.
 * Its PATH is the honest, stable part, so an absolute URL is reduced to
 * `pathname + search` and reported as a `substrate_path`. Anything that parses
 * as neither returns null, and the caller falls back to the composed path.
 *
 * Two things it refuses, because the whole value of a `substrate_path` is the
 * promise that it addresses OUR platform:
 *   - an absolute URL on any origin other than the configured platform-api
 *     base. Keeping only its pathname would strip a foreign host and re-present
 *     that host's path as a record on our substrate.
 *   - a path that is not under `/api/`. `/` and `/健康` are not record paths,
 *     and accepting one would let it preempt the correct composed bill path.
 */
function substrateSuppliedPath(value: string | null): McpLocator | null {
  if (!value) return null
  // `//host/api/bills/HB1001` starts with `/` but is a network-path reference to
  // a FOREIGN origin. `substratePath` refuses it, and refusing here first means
  // the caller falls back to the composed path instead of a substrate quirk
  // turning a good read into a metered tool failure.
  if (value.startsWith('//') || value.startsWith('/\\')) return null
  if (value.startsWith('/')) {
    return isPlatformRecordPath(value) ? substratePath('platform', value) : null
  }
  if (isAbsoluteHttpUrl(value)) {
    try {
      const parsed = new URL(value)
      if (!isPlatformOrigin(parsed.origin)) return null
      const path = `${parsed.pathname}${parsed.search}`
      return isPlatformRecordPath(path) ? substratePath('platform', path) : null
    } catch {
      return null
    }
  }
  return null
}

/** A record path on the platform-api, not the API root or some other surface. */
function isPlatformRecordPath(path: string): boolean {
  return path.startsWith('/api/') && path.length > '/api/'.length
}

/**
 * Does this origin belong to the platform-api this server actually reads?
 *
 * `statelegBase()` is the one place the base is resolved (env or the production
 * default), so this stays true across deploys without a second host constant.
 */
function isPlatformOrigin(origin: string): boolean {
  try {
    return new URL(statelegBase()).origin === origin
  } catch {
    // A relative base (the dev proxy) has no origin, so nothing matches it.
    return false
  }
}

/**
 * A row that carries no identifier at all. The source_id names WHERE the record
 * sat in this response rather than claiming an id it does not have — the same
 * honesty rule as the locator itself.
 */
function unidentified(
  tool: string,
  i: number,
  sourceType: McpPlainSourceType,
  missing: string,
): McpProvenanceEntry {
  return unavailable(
    `${tool}#${i}`,
    sourceType,
    `This record carries no ${missing}, so there is no source record to cite.`,
  )
}

/** Bills: the ArkLeg PDF when the record has one, else the bill record path. */
function billEntries(
  tool: string,
  rows: Array<Record<string, unknown>>,
): Array<McpProvenanceEntry> {
  return rows.map((r, i) => {
    const billId = str(r, 'bill_id')
    if (!billId) return unidentified(tool, i, 'bill', 'bill_id')
    return cited(
      billId,
      'bill',
      preferUrl(str(r, 'pdf_url'), P.bill(billId, measureRef(r))),
    )
  })
}

/**
 * A sentence for each substrate diff-unavailable reason code.
 *
 * Only a FALLBACK: the substrate sends its own `message` and that is what gets
 * relayed. This exists so a reason code from a deploy whose message field was
 * dropped (or a future code this table predates) still produces a provenance
 * entry that says something true instead of an empty reason string. Kept in this
 * module rather than in the client because it is provenance PROSE, not part of
 * the wire type.
 */
// Keyed by the reason UNION, not by `string`: a substrate reason that is renamed
// or added now fails the typecheck here instead of silently losing its fallback
// sentence, which is exactly the drift this table exists to absorb.
// `provenance.test.ts` pins coverage of the union at runtime too.
// The literal is annotated with the reason UNION (not `string`) so a substrate
// reason that gets renamed or added fails the typecheck HERE, instead of silently
// losing its fallback sentence — exactly the drift this table exists to absorb.
// `stateleg-tools.test.ts` pins the same coverage at RUNTIME, because CI does not
// currently fail on a typecheck error (see the deferred-work ledger).
const DIFF_SENTENCE_LITERAL: Record<BillDiffUnavailableReason, string> = {
  version_not_found:
    'The substrate holds no stored version for that doc_id, so there is no document to cite.',
  text_not_extracted:
    'The substrate has not extracted the text of one of these versions, so neither side of a redline exists to cite.',
  text_extract_failed:
    'Text extraction failed for one of these versions, so there is no compared document to cite.',
  text_empty:
    'One of these versions has no extractable text (likely a scanned image), so there is no compared document to cite.',
  same_version: 'Both sides name the same version, so there is no comparison to cite.',
}

/**
 * The same table with a NULL PROTOTYPE, which is the one that gets indexed: the
 * key comes off a substrate payload, so a reason of 'constructor' or 'toString'
 * would otherwise resolve to an inherited Function and be relayed as the reason —
 * a value `JSON.stringify` then drops, leaving an entry with no explanation at all.
 */
export const DIFF_UNAVAILABLE_SENTENCES: Readonly<Record<string, string>> =
  Object.assign(Object.create(null) as Record<string, string>, DIFF_SENTENCE_LITERAL)

/** The fallback sentence for a reason code, or null when there is no code. */
function diffUnavailableSentence(reason: string | null | undefined): string | null {
  return (reason ? DIFF_UNAVAILABLE_SENTENCES[reason] : null) ?? null
}

/**
 * Whether a diff side is IDENTIFIED, which is a stronger claim than "present".
 *
 * The same rule `diffVersionEntry` applies below (`doc_id` present and >= 1).
 * It lives here as one predicate because `run` and `provenance` must agree on it:
 * if `run` calls a side identified that provenance then cites as `unidentified`,
 * the tool ships a delivered redline with nothing openable behind it.
 */
function isIdentifiedDiffSide(ref: unknown): boolean {
  const rec = asRecord(ref)
  if (!rec) return false
  const docId = int(rec, 'doc_id')
  return docId !== null && docId >= 1
}

/**
 * The one wrong answer this tool can give SILENTLY: a caller that passes the
 * later version as `from_doc` gets a correct redline computed in reverse, so
 * every line the amendment ADDED reads as one it STRUCK.
 *
 * `from_doc < to_doc` is not the test — LegiScan doc ids are not guaranteed
 * monotonic across a bill's versions. `filed_date` is, and the substrate returns
 * it on both resolved sides, so the ordering is checkable after the fact. Only
 * a strictly LATER from-side warns: equal dates (two versions filed the same day)
 * and a missing date on either side say nothing either way, and a warning nobody
 * can act on is worse than none.
 */
function reversedPairWarning(
  from: { filed_date: string | null } | null,
  to: { filed_date: string | null } | null,
): string | null {
  const f = from?.filed_date
  const t = to?.filed_date
  if (!f || !t || f <= t) return null
  return (
    `from_doc was filed ${f} and to_doc was filed ${t}, so this redline was ` +
    'computed BACKWARDS: lines shown as removed were in fact added, and vice ' +
    'versa. Do not describe this diff — call again with the two doc ids swapped.'
  )
}

/**
 * ONE side of a version-to-version redline.
 *
 * `pdf_url` then `source_url` then nothing — both are STORED COLUMNS on the
 * substrate's `DiffVersionRef` (`bill_versions.pdf_url` and the url actually
 * fetched, recorded at fetch time), so either one is a link read verbatim off
 * the record. When both are absent the side is `unavailable`: the diff response
 * does not repeat the measure number, and the `bill_id` the CALLER passed is not
 * evidence (same rule as `voteEntries` below), so there is no honest record path
 * to compose here.
 *
 * `i` is the side's position in the response (0 = from, 1 = to), used only when
 * the ref carries no `doc_id` and therefore has no identity of its own.
 */
function diffVersionEntry(
  tool: string,
  i: number,
  ref: Record<string, unknown> | null,
): McpProvenanceEntry {
  // `int` admits 0, and `doc:0` is not a document — LegiScan doc ids start at 1,
  // so a zero here is a missing id wearing a number, and citing it would claim a
  // record identity that cannot exist.
  const docId = ref ? int(ref, 'doc_id') : null
  if (!ref || docId === null || docId < 1) {
    return unidentified(tool, i, 'bill_version', 'doc_id')
  }
  const sourceId = `doc:${docId}`
  const pdfUrl = str(ref, 'pdf_url')
  if (isAbsoluteHttpUrl(pdfUrl)) return cited(sourceId, 'bill_version', urlLocator(pdfUrl))
  const sourceUrl = str(ref, 'source_url')
  if (isAbsoluteHttpUrl(sourceUrl)) {
    return cited(sourceId, 'bill_version', urlLocator(sourceUrl))
  }
  return unavailable(
    sourceId,
    'bill_version',
    'This version carries neither a stored ArkLeg PDF link nor a recorded ' +
      'fetch url, so there is no document to open for it.',
  )
}

/**
 * Roll calls, for both vote tools.
 *
 * The bill-scoped response (`BillVotes`) does NOT repeat the measure number on
 * each roll call, so a vote with no `source_url` there has nothing to point at
 * — and the measure number the CALLER passed is not evidence, so it is not used
 * as a substitute. The legislator-scoped rows do carry `bill_id`, which is why
 * the same extractor serves both.
 */
function voteEntries(
  tool: string,
  rows: Array<Record<string, unknown>>,
): Array<McpProvenanceEntry> {
  return rows.map((r, i) => {
    const voteId = str(r, 'vote_id')
    if (!voteId) return unidentified(tool, i, 'vote', 'vote_id')
    const sourceUrl = str(r, 'source_url')
    if (isAbsoluteHttpUrl(sourceUrl)) return cited(voteId, 'vote', urlLocator(sourceUrl))
    const billId = str(r, 'bill_id')
    if (billId) return cited(voteId, 'vote', P.billVotes(billId, measureRef(r)))
    return unavailable(
      voteId,
      'vote',
      'This roll call carries no ArkLeg source_url, and the bill-scoped vote ' +
        'response does not repeat the measure number, so no record path resolves it.',
    )
  })
}

/** Timestamped hearing speech. Every entry is anchored (hearing_id + start_ms). */
function transcriptEntries(
  tool: string,
  rows: Array<Record<string, unknown>>,
): Array<McpProvenanceEntry> {
  return rows.map((r, i) => {
    const hearingId = str(r, 'hearing_id')
    const startMs = int(r, 'start_ms')
    if (!hearingId) {
      return unidentified(tool, i, 'hearing', 'hearing_id')
    }
    // A hit WITH a hearing but no usable timestamp is not an unidentified row:
    // the hearing is a real, citable record, and reporting "carries no
    // hearing_id" would throw away a reference the response actually made. Only
    // the moment inside it is missing, so the transcript is still the locator.
    if (startMs === null) {
      return cited(
        hearingId,
        'hearing',
        P.mediaTranscript(hearingId),
      )
    }
    return citedTranscript(hearingId, startMs, P.mediaTranscript(hearingId), i)
  })
}

/**
 * The SUBJECT of a payload — the one parent record the response is ABOUT.
 *
 * Several tools answer with a parent record PLUS a list: `resolve_committee`
 * and `get_committee_members` are the committee itself, and the composite tools
 * carry a parent alongside their rows (a member's name/party/district beside
 * `bills` or `quotes`, a committee beside `changes`). Citing only the list left
 * every parent claim uncited, and on an EMPTY list the whole result shipped
 * `provenance: []` — which the client contract states means "the result
 * contains no records at all", while substrate facts about a real person sat in
 * `result` unbacked. The subject is cited whether or not the list has rows.
 */
function subjectEntries(
  tool: string,
  data: unknown,
  idKey: string,
  sourceType: McpPlainSourceType,
  locator: (id: string) => McpLocator,
): Array<McpProvenanceEntry> {
  const rec = asRecord(data)
  if (!rec) return []
  const id = str(rec, idKey)
  // `#subject`, NOT `#0`: on a composite payload the row at index 0 can ALSO be
  // unidentified, and two different records sharing a source_id silently
  // collapse in any client that keys citations by id.
  if (!id) {
    return [
      unavailable(
        `${tool}#subject`,
        sourceType,
        `This response carries no ${idKey}, so there is no source record to cite.`,
      ),
    ]
  }
  return [cited(id, sourceType, locator(id))]
}

/** One committee record, for the two committee-shaped payloads. */
function committeeEntries(
  tool: string,
  data: unknown,
): Array<McpProvenanceEntry> {
  return subjectEntries(tool, data, 'committee_id', 'committee', P.committee)
}

/* ── Money / campaign finance (the `money` scope, story 3.2) ─────────────────
 * The Arkansas Watch disclosure API publishes NO public page per filing, so
 * every money citation is a `watch` substrate path — the record's own path on the
 * endpoint the client reads (the transaction-window query string a given tool
 * appends is metadata about that read, not part of the record's identity, so it
 * rides in `coverage`). There is no url branch here at all, which is the honest shape
 * for this dataset rather than an omission: a plausible SoS portal link built
 * from a filer id is exactly the fabrication AD-21 forbids.
 */

/**
 * A substrate payload as it can ACTUALLY arrive, rather than as its type claims.
 *
 * The Watch client's return types are TOTAL — every block declared present — but a
 * 200 is not a contract: an older deploy can omit a section (`report_name` and the
 * snapshot range are already documented as such in the client), and a JSON `null`
 * body arrives as `null`. Reading straight through a missing block would turn a
 * successful disclosure read into a metered tool failure, which is a worse answer
 * than "that block is not here".
 *
 * Stating that in the TYPE, rather than guarding a value the compiler believes is
 * total, is what keeps the guards below alive: on a non-nullable type the linter
 * reads every `?.` as dead code and the next reader deletes it.
 */
type MaybePartial<T> = { [K in keyof T]?: T[K] | null } | null

/**
 * A Watch FILER id, which arrives as a NUMBER but which an older deploy could
 * send as its decimal string — so neither `str` nor `int` covers it alone, and
 * either one would report a filer as unidentified while its id sat right there
 * in the payload.
 *
 * DIGITS ONLY, and > 0. The upstream ids are a numeric primary key, so anything
 * else is not an id we failed to recognize — it is a placeholder wearing the
 * field, and the damage is specific: a `filer_id` of `'n/a'` would become the
 * cited path `/api/filers/n%2Fa`, a locator that resolves to nothing and claims a
 * record identity that cannot exist. Zero is refused for the same reason
 * `diffVersionEntry` refuses `doc:0`. An unusable id gets the `unavailable(...)`
 * entry instead, which says the true thing.
 *
 * The upper bound is the same int32 ceiling `get_money_filer` puts on its input,
 * and it is here because `String(1e21)` is `'1e+21'`: an out-of-range integer
 * would otherwise be cited as `/api/filers/1e%2B21`, a locator in exponent
 * notation naming a record no key could be.
 */
const WATCH_FILER_ID_MAX = 2147483647

function watchFilerId(rec: Record<string, unknown>, key: string): string | null {
  const v = rec[key]
  if (typeof v === 'number') {
    return Number.isInteger(v) && v > 0 && v <= WATCH_FILER_ID_MAX ? String(v) : null
  }
  if (typeof v !== 'string') return null
  const trimmed = v.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const n = Number(trimmed)
  return n > 0 && n <= WATCH_FILER_ID_MAX ? String(n) : null
}

/**
 * A Watch ENTITY-GROUP id, which is genuinely a free-form string upstream (the
 * grouping key, not a counter), so the only thing that can be checked is that
 * something is there. Blank-after-trim is a missing id, never a citable one.
 *
 * A dot segment is refused for the same reason `get_money_donor`'s input schema
 * refuses one: `encodeURIComponent` leaves `.` and `..` intact, so
 * `/api/entity-groups/..` normalizes to the COLLECTION endpoint while the
 * locator claims to name a record. The input guard alone does not cover this —
 * a group_id also arrives from a payload row.
 */
function watchGroupId(rec: Record<string, unknown>, key: string): string | null {
  const v = rec[key]
  if (typeof v !== 'string') return null
  const trimmed = v.trim()
  if (trimmed === '' || trimmed === '.' || trimmed === '..') return null
  return trimmed
}

/**
 * One filer record. `source_id` is composite (`filer:<id>`) following
 * `citedTranscript`'s precedent: a numeric filer id and a string group id can
 * collide as bare values, and two different records sharing one `source_id`
 * silently collapse in any client that keys citations by id.
 */
function moneyFilerEntry(
  tool: string,
  i: number,
  rec: Record<string, unknown>,
): McpProvenanceEntry {
  const filerId = watchFilerId(rec, 'filer_id')
  if (!filerId) return unidentified(tool, i, 'money_filer', 'usable filer_id')
  return cited(`filer:${filerId}`, 'money_filer', P.watchFiler(filerId))
}

/**
 * A list of filer records (search results, the top-committees listing), or the
 * one entry that says the list itself could not be read.
 *
 * An empty array is what a list with no matches cites, so on its own it cannot
 * carry the difference between "no filer matched" and "the API returned no list
 * at all" — and the second is exactly what the tool's `available: false` branch
 * exists to report. A client reading only the provenance layer would see the same
 * nothing for both, so the unavailable branch says so in a citation too.
 */
function moneyFilerEntries(
  tool: string,
  data: unknown,
  key: string,
): Array<McpProvenanceEntry> {
  const unread = moneyUnreadList(tool, data, 'money_filer', 'filer')
  return unread ?? recordsAt(data, key).map((r, i) => moneyFilerEntry(tool, i, r))
}

/**
 * The one provenance entry a list tool emits when its `available: false` branch
 * fired — `null` when the read succeeded and the rows should be cited normally.
 */
function moneyUnreadList(
  tool: string,
  data: unknown,
  sourceType: McpPlainSourceType,
  noun: string,
): Array<McpProvenanceEntry> | null {
  const rec = asRecord(data)
  if (rec?.available !== false) return null
  return [
    unavailable(
      `${tool}#list`,
      sourceType,
      `The disclosure API returned no ${noun} list for this request, so there is ` +
        'no source record to cite. This is NOT a citation-free empty result: an ' +
        'empty match cites nothing because nothing matched, whereas this list was ' +
        'never read.',
    ),
  ]
}

/**
 * The SUBJECT of a filer-scoped payload — the one disclosure record the whole
 * answer came out of, cited whether or not its lists have rows.
 *
 * This is also the row-level citation for CONTRIBUTIONS, deliberately: the client
 * has no `GET /api/transactions/{id}`, so a receipt has no record of its own to
 * point at and is cited by the filer record that disclosed it. The transaction
 * window that read is not part of the locator (see `P.watchFiler`); it is
 * disclosed in the result's `coverage`.
 */
function moneyFilerSubject(tool: string, data: unknown): Array<McpProvenanceEntry> {
  const rec = asRecord(data)
  if (!rec) return []
  const filer = asRecord(rec.filer)
  const filerId = filer ? watchFilerId(filer, 'filer_id') : null
  // `#subject` rather than `#0`, the same rule `subjectEntries` follows: the id
  // describes WHERE the record sat in this response, and a subject that borrowed
  // row 0's id would collide the day a filer list joins this payload.
  if (!filerId) {
    return [
      unavailable(
        `${tool}#subject`,
        'money_filer',
        'This response carries no filer record with a usable filer_id, so there ' +
          'is no disclosure record to cite. The filer id passed in is not ' +
          'evidence the substrate returned one.',
      ),
    ]
  }
  return [cited(`filer:${filerId}`, 'money_filer', P.watchFiler(filerId))]
}

/** One donor identity (an entity group). Same composite-id reasoning as filers. */
function moneyDonorEntry(
  tool: string,
  i: number,
  rec: Record<string, unknown>,
): McpProvenanceEntry {
  const groupId = watchGroupId(rec, 'group_id')
  if (!groupId) return unidentified(tool, i, 'money_donor', 'usable group_id')
  return cited(`entity_group:${groupId}`, 'money_donor', P.watchEntityGroup(groupId))
}

/** Same unread-list rule as `moneyFilerEntries`. */
function moneyDonorEntries(
  tool: string,
  data: unknown,
  key: string,
): Array<McpProvenanceEntry> {
  const unread = moneyUnreadList(tool, data, 'money_donor', 'donor')
  return unread ?? recordsAt(data, key).map((r, i) => moneyDonorEntry(tool, i, r))
}

/**
 * The SUBJECT of a donor-scoped payload — the entity group the variants and the
 * recipient list were both read out of.
 *
 * The recipients are NOT cited individually: they arrive as `{filerId, name,
 * total}` rollups computed inside this group's response, not as filer records
 * that were read, and citing each one at its own `/api/filers/{id}` path would
 * claim a read that never happened. The group record is where those totals live.
 */
function moneyDonorSubject(tool: string, data: unknown): Array<McpProvenanceEntry> {
  const rec = asRecord(data)
  if (!rec) return []
  const group = asRecord(rec.group)
  const groupId = group ? watchGroupId(group, 'group_id') : null
  if (!groupId) {
    return [
      unavailable(
        `${tool}#subject`,
        'money_donor',
        'This response carries no donor group with a usable group_id, so there ' +
          'is no donor record to cite. The group id passed in is not evidence ' +
          'the substrate returned one.',
      ),
    ]
  }
  return [cited(`entity_group:${groupId}`, 'money_donor', P.watchEntityGroup(groupId))]
}

/**
 * How many transactions each money tool asks the filer endpoint for.
 *
 * The same two windows `/api/stategov/money-filer` uses, and for the same reason:
 * the receipts ledger wants many rows while an aggregate answer only needs the
 * totals that ride alongside them. They are named constants because the number is
 * a published CAVEAT (it rides in each result's `coverage`), not just a request
 * parameter — see `P.watchFiler` for why it is deliberately NOT in the locator.
 */
const MONEY_RECEIPT_TXN_LIMIT = 200
const MONEY_AGGREGATE_TXN_LIMIT = 25

/**
 * `searchFilers` pins `limit=50` server-side (arkansas-watch-api.ts) and takes no
 * page argument, so this mirrors that number ONLY to disclose it in `coverage`.
 * A full page is a truncated answer, and an undisclosed truncation on a name
 * search reads as "these are all the committees called that".
 */
const MONEY_FILER_SEARCH_PAGE = 50

/**
 * The reconciliation's caveat, identical on both branches because it describes the
 * READ, not the result. The description told a caller the split covers "the
 * transaction window read" and then handed back no number for it, which is a
 * caveat a caller cannot size or repeat.
 */
const MONEY_RECONCILIATION_COVERAGE =
  `The filer was read at the ${MONEY_AGGREGATE_TXN_LIMIT}-transaction window. The ` +
  'disclosure API does not state whether it computes this provenance split over the ' +
  'whole ledger or only that window, so report the split as what the API returned ' +
  'and not as a certified all-filings baseline.'

/**
 * A donor/payee name fit to show, or null.
 *
 * The SoS ledger records an unreadable giver as a literal "UNKNOWN" — and, in
 * practice, as "UNKNOWN DONOR" and "Unknown - non-itemized" too, which are the
 * same artifact with a suffix. So this matches the app's `shapeSpending`
 * (`stategov-money.ts`) on the PREFIX, case-insensitively: an exact-equality test
 * let every suffixed variant through as if it were a real donor's name. A null
 * stays null all the way out — coercing it to "Unknown donor" would invent a
 * display string the disclosure never contained.
 */
function moneyName(value: unknown): string | null {
  const name = typeof value === 'string' ? value.trim() : ''
  if (!name || /^unknown/i.test(name)) return null
  return name
}

/**
 * One finite number off a payload field, or null.
 *
 * `MaybePartial` only makes a payload's TOP-LEVEL keys optional; every array
 * ELEMENT below them stays total to the compiler, so a row that lost a column is
 * an unguarded `undefined` that arithmetic turns into `NaN` — and `NaN` serializes
 * to JSON `null`, i.e. a silent hole in a dollar figure. Same rule
 * `moneySourceBreakdown` already applies to the reconciliation block.
 */
function moneyNum(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/**
 * A published filer id, tolerating the string form — or null.
 *
 * The bounds are `get_money_filer`'s input bounds, deliberately: this id exists
 * to be handed to that tool, so a value it would reject is not an id worth
 * publishing. `watchFilerId` (the citation side) enforces the same range.
 */
function moneyFilerIdOut(value: unknown): number | null {
  const n =
    typeof value === 'string' && /^\d+$/.test(value.trim())
      ? Number(value.trim())
      : moneyNum(value)
  if (n === null || !Number.isInteger(n) || n < 1 || n > WATCH_FILER_ID_MAX) return null
  return n
}

/**
 * The rows of one payload BLOCK, or `null` when the payload carried no such block.
 *
 * The null is the whole point: an ABSENT block and a PRESENT-but-empty one are
 * different facts ("we cannot see this" vs "there is none of it"), and collapsing
 * the first into `[]` is the zeroed-aggregate failure the money surface must not
 * commit. A non-array where an array was expected is treated as absent rather than
 * thrown on — a malformed payload must not turn a successful read into a metered
 * failure.
 *
 * The elements come back RAW, so a caller that publishes a drop count (the receipts
 * ledger) can see a non-object row rather than having it filtered away before it
 * could be counted. Everything else pairs this with `moneyRecords`.
 */
function moneyRows(value: unknown): Array<unknown> | null {
  return Array.isArray(value) ? value : null
}

/** The object elements of a block; a non-object row has nothing in it to read. */
function moneyRecords(rows: Array<unknown>): Array<Record<string, unknown>> {
  return rows.map(asRecord).filter((r): r is Record<string, unknown> => r !== null)
}

/**
 * Transactions → the ledger receipt shape `filterReceipts` filters, plus a count
 * of the rows that could not be read at all.
 *
 * A row with no finite `amount` is DROPPED rather than carried as a zero or a
 * `NaN`: it would otherwise land in `matched_total` as a silent hole, and
 * `LedgerReceipt.amount` is the field every filter and sort keys off. The drop is
 * counted and published so it is a disclosed gap and not a disappearance.
 */
function toLedgerReceipts(transactions: Array<unknown>): {
  receipts: Array<MoneyReceipt>
  unusable: number
} {
  const receipts: Array<MoneyReceipt> = []
  let unusable = 0
  for (const raw of transactions) {
    const t = asRecord(raw)
    if (!t) {
      unusable += 1
      continue
    }
    const amount = moneyNum(t.amount)
    const id = typeof t.id === 'string' || typeof t.id === 'number' ? String(t.id) : null
    if (amount === null || id === null) {
      unusable += 1
      continue
    }
    const source = moneyStr(t.source)
    receipts.push({
      id,
      // Trimmed like every other string here. Untrimmed, a leading-space date
      // fails BOTH the `year` filter's `startsWith` and the `/^\d{4}/` test that
      // decides `undated_excluded` — reported as "no usable date" with the date
      // sitting right there.
      date: moneyStr(t.date),
      donor: moneyName(t.from_name),
      amount,
      // `source === 'ocr_paper'` and nothing else, which is what keeps
      // `recovered_only` filtering honest: an unknown-source row is never treated
      // as recovered. It is also never PUBLISHED as `false` — see `moneyReceiptOut`.
      recovered: source === 'ocr_paper',
      source,
      report: moneyStr(t.report_name),
      reportFiledDate: moneyStr(t.report_filed_date),
    })
  }
  return { receipts, unusable }
}

/**
 * A receipt carrying the raw `source` column alongside the filter-facing boolean.
 *
 * `LedgerReceipt.recovered` is a non-nullable boolean because the app's own money
 * surface renders a badge off it, and `filterReceipts` keys `recovered_only` on it.
 * That is fine INSIDE the filter, and wrong on the wire — so the raw column rides
 * along and the published row is derived from it.
 */
type MoneyReceipt = LedgerReceipt & { source: string | null }

/**
 * One published contribution row.
 *
 * `recovered` goes out `null` unless the ledger said one of the two things this
 * dataset defines (`arkansas-watch-api.ts`: `api` = the SoS digitized it,
 * `ocr_paper` = we recovered it from scanned paper). An ABSENT `source` is the
 * obvious case, but an UNRECOGNIZED one is the same mistake wearing a value: a
 * `false` derived from `'paper'`, `'API'` or a code the pipeline renames next
 * year asserts "the SoS digitized this row" — the strongest claim this dataset
 * makes — out of a field we did not understand. The raw `source` is echoed either
 * way, so a caller can see exactly what the ledger said.
 */
const MONEY_BASELINE_SOURCE = 'api'

function moneyReceiptOut(r: MoneyReceipt) {
  const known = r.source === MONEY_BASELINE_SOURCE || r.source === 'ocr_paper'
  return {
    id: r.id,
    date: r.date,
    donor: r.donor,
    amount: r.amount,
    recovered: known ? r.recovered : null,
    source: r.source,
    report: r.report,
    reportFiledDate: r.reportFiledDate,
  }
}

/** A non-blank string off a payload field, or null. */
function moneyStr(value: unknown): string | null {
  const s = typeof value === 'string' ? value.trim() : ''
  return s === '' ? null : s
}

/**
 * One published donor-group row.
 *
 * The group NAME goes through `moneyName` for the same reason a receipt's donor
 * does — the grouping is built from the SoS spellings, so "UNKNOWN" and its
 * suffixed variants arrive here too, and echoing one as a donor identity would put
 * a data artifact on the page as a giver. Every other field is verbatim.
 */
function moneyGroupOut(rec: Record<string, unknown>) {
  return { ...rec, group_name: moneyName(rec.group_name) }
}

/** One recorded name variant behind a donor group. */
function moneyVariantOut(rec: Record<string, unknown>) {
  return {
    party_id: moneyStr(rec.party_id),
    canonical_name: moneyName(rec.canonical_name),
    canonical_state: moneyStr(rec.canonical_state),
    canonical_zip5: moneyStr(rec.canonical_zip5),
  }
}

/**
 * One recipient rollup off a donor group.
 *
 * `total` can go out null (the recipient's identity is still real even if its
 * total is unreadable), where a receipt with no amount is dropped instead — a
 * receipt IS its amount.
 */
function moneyRecipientOut(rec: Record<string, unknown>) {
  return {
    // A numeric STRING counts: `watchFilerId` already accepts one when it builds
    // the citation for the same record, and rejecting it only here would null the
    // hand-off this tool's description promises (`recipients` → get_money_filer)
    // on a payload the provenance layer happily cited. The BOUNDS come from the
    // same place for the same reason: `get_money_filer` takes an int in
    // 1..2147483647, so publishing a 0, a negative or a fraction here would hand
    // the caller an id the documented next call always rejects.
    filerId: moneyFilerIdOut(rec.filerId),
    name: moneyName(rec.name),
    total: moneyNum(rec.total),
  }
}

/**
 * A donor row carrying the raw contribution count alongside the filter-facing one.
 *
 * `LedgerDonor.count` is a non-nullable number because the app's money surface
 * renders it, so an absent `nContributions` has to become SOMETHING to satisfy the
 * shared shape. Zero is the one thing it must not become on the wire — "this donor
 * gave once" and "the payload did not say how many times" are different facts —
 * so the raw value rides along and the published row is derived from it, exactly
 * as `MoneyReceipt` does for `source`.
 */
type MoneyDonor = LedgerDonor & { rawCount: number | null }

/** One published donor row: the absent count goes out null, never 0. */
function moneyDonorOut(d: MoneyDonor) {
  return { groupId: d.groupId, name: d.name, total: d.total, count: d.rawCount, kind: d.kind }
}

/**
 * Aggregated donors → the ledger donor shape `filterDonors` filters, plus a count
 * of the rows that could not be read.
 *
 * Same drop-and-count rule as the receipts: a donor with no finite total cannot be
 * ranked or summed, and inventing a zero for it would put a giver at the bottom of
 * a "largest donors" list on a number nobody disclosed. The drop is COUNTED for the
 * same reason the receipts' is — a giver silently missing from a "largest donors"
 * answer is an undisclosed gap in exactly the list the caller asked for.
 */
function toLedgerDonors(donors: Array<Record<string, unknown>>): {
  donors: Array<MoneyDonor>
  unusable: number
} {
  const out: Array<MoneyDonor> = []
  let unusable = 0
  for (const d of donors) {
    const total = moneyNum(d.total)
    const groupId = moneyStr(d.groupId)
    if (total === null || groupId === null) {
      unusable += 1
      continue
    }
    const rawCount = moneyNum(d.nContributions)
    out.push({
      groupId,
      name: moneyName(d.name),
      total,
      count: rawCount ?? 0,
      rawCount,
      kind: moneyStr(d.kind),
    })
  }
  return { donors: out, unusable }
}

/**
 * A monthly contribution series fit for `rollupByYear`.
 *
 * `rollupByYear` guards the year but adds `amount ?? 0`, so a string amount from a
 * bent payload would concatenate rather than add. Sanitizing here keeps that helper
 * shared with the app route untouched.
 *
 * A dropped point is money that quietly leaves a published per-year total, so the
 * count comes back with the series and is reported alongside `by_year`.
 *
 * The date must look like a YEAR, not merely be a non-blank string. `rollupByYear`
 * computes `Number(date.slice(0, 4))` and `continue`s on `NaN`, so a point dated
 * `'unknown'` would survive this guard and then have its dollars silently leave
 * `by_year` — uncounted, since the drop happened downstream of the counter. The
 * one path where money could still vanish from a published total without saying so.
 */
function toTimeseries(points: Array<Record<string, unknown>>): {
  points: Array<{ date: string; amount: number }>
  unusable: number
} {
  const out: Array<{ date: string; amount: number }> = []
  let unusable = 0
  for (const p of points) {
    const date = moneyStr(p.date)
    const amount = moneyNum(p.amount)
    if (date === null || amount === null || !/^\d{4}/.test(date)) {
      unusable += 1
      continue
    }
    out.push({ date, amount })
  }
  return { points: out, unusable }
}

/**
 * The recovered-paper reconciliation block, or null when the payload does not
 * carry one.
 *
 * ALL FOUR numbers are required. A partial block cannot be split into "SoS
 * baseline" and "recovered" without filling the gap with a zero, and a zero here
 * is a claim — "the SoS digitized none of this" or "we recovered nothing" — that
 * a missing field never made. Null sends the tool down its unavailable branch
 * instead.
 */
function moneySourceBreakdown(value: unknown): {
  api: number
  ocr_paper: number
  api_n: number
  ocr_paper_n: number
} | null {
  const rec = asRecord(value)
  if (!rec) return null
  const nums = ['api', 'ocr_paper', 'api_n', 'ocr_paper_n'].map((k) => {
    const v = rec[k]
    return typeof v === 'number' && Number.isFinite(v) ? v : null
  })
  if (nums.some((n) => n === null)) return null
  const [api, ocrPaper, apiN, ocrPaperN] = nums as Array<number>
  return { api, ocr_paper: ocrPaper, api_n: apiN, ocr_paper_n: ocrPaperN }
}

/* ── Transcript projections (server 3.0.0) ───────────────────────────────────
 * Speaker attribution is HEARING-LEVEL, never turn-level (ruled 2026-07-29).
 * Structured data proves who held an office or who was scheduled to appear; it
 * never proves who spoke in a given turn. So every turn-shaped record the MCP
 * publishes is projected through an explicit PICK below.
 *
 * PICK, never `Omit<>` / object-rest exclusion, and that direction is the whole
 * point. media-api has already grown speaker fields after the fact
 * (`external_speaker_id`, `speaker_display_name`), and it serves segments, hits
 * and hearing rows from one resolver — so an exclusion list is a promise that
 * someone will remember to extend it. With an allow-list the failure mode of a
 * forgotten field is "a navigation field went missing", which a reader notices;
 * with an exclusion list it is "a speaker name shipped to every customer by
 * default", which nobody notices until it is a published claim.
 */

/** Why the opaque voice-cluster tag is missing when it is. */
const DIARIZATION_UNAVAILABLE_REASON =
  'The substrate served no diarization label for this turn, so there is no ' +
  'voice-cluster boundary distinguishing this speaker from the next one. No ' +
  'speaker identity is asserted either way.'

/** Why the AI recap does not ride on the wire. */
const RECAP_WITHHELD_REASON =
  'Withheld from the MCP wire (server 3.0.0). The recap is generated from a ' +
  'speaker-attributed rendering of this transcript and names speakers in ' +
  'prose, and speaker attribution is hearing-level, never turn-level — the ' +
  'substrate cannot prove who spoke in a given turn. Read the verbatim ' +
  'timestamped segments and attribute nothing to a named member from them.'

/** Why there is no chair / presenting-sponsor header (AD-21: defer, never infer). */
const HEARING_HEADER_UNAVAILABLE_REASON =
  'Deferred, not inferred. A chair / presenting-sponsor header would need a ' +
  'roster as of the hearing DATE and a presenter on the agenda item, and the ' +
  'substrate carries neither. It is never derived from the present-day ' +
  'roster, so who presided or presented is not stated here.'

/** Why the per-legislator quote reel no longer exists. */
const QUOTES_RETIRED_REASON =
  'Retired 2026-07-29: speaker attribution is hearing-level, never turn-level. ' +
  'The substrate can prove who held an office or was scheduled to appear, not ' +
  'who spoke in a given turn, so a per-legislator quote reel cannot be built ' +
  'honestly. Use search_transcripts for verbatim timestamped text.'

/**
 * ONE transcript turn as the MCP publishes it: a timestamped, UNNAMED boundary.
 *
 * Dropped on purpose: `legislator_id`, `legislator_name`, `external_speaker_id`
 * and `speaker_display_name` (identities the record cannot support), plus
 * `confidence` and `source_method` — both describe HOW a speaker identity was
 * attributed, so with no identity on the turn they qualify a claim that is no
 * longer made, and a lingering `confidence: 0.94` invites a client to
 * reconstruct one. `words[].confidence` is ASR word timing, unrelated, and stays.
 */
function mcpTranscriptSegment(seg: TranscriptSegment, includeWords = true) {
  // The substrate may serve this absent, null or blank. It is the only speaker
  // boundary a client has left, so its absence is stated rather than implied —
  // and SERVER_INSTRUCTIONS promises absence inside `result` is always an
  // object, never a bare null.
  const label = typeof seg.diarization_label === 'string' ? seg.diarization_label.trim() : ''
  return {
    idx: seg.idx,
    start_ms: seg.start_ms,
    end_ms: seg.end_ms,
    text: seg.text,
    diarization_label: label
      ? label
      : { available: false as const, reason: DIARIZATION_UNAVAILABLE_REASON },
    // `== null` catches BOTH undefined (older deployments) and an explicit
    // null (a hearing transcribed before word timing was captured): a bare
    // `null` here would read as "this turn has no words", which is not a claim
    // the record made.
    //
    // The words are PICKed too, for the same reason the segment is: they are
    // the one nested array the substrate serves from the same resolver, so a
    // per-word speaker field added later would ship the day it lands.
    ...(!includeWords || seg.words == null
      ? {}
      : {
          words: seg.words.map((w) => ({
            text: w.text,
            start_ms: w.start_ms,
            end_ms: w.end_ms,
            // ASR word-timing confidence, unrelated to speaker attribution —
            // it stays. Omitted rather than nulled when the record lacks it.
            ...(w.confidence == null ? {} : { confidence: w.confidence }),
          })),
        }),
  }
}

/**
 * ONE hearing transcript as the MCP publishes it.
 *
 * The ROOT is picked too, not just the segments. Stripping every name off the
 * turns and then spreading `...t` shipped `summary` — the AI recap, written by
 * feeding a model `"Rep. Jones: …"` lines — in the same payload: the segments
 * went unnamed and the very next field said "Rep. Wooten presented HB1082".
 * The recap is therefore replaced by an availability object rather than
 * dropped, so a client that read `result.summary` gets a reason instead of a
 * silent disappearance (AD-9 posture). The app's own hearing reader keeps the
 * recap — that is a separate surface with a human in front of it.
 */
/**
 * Transcript paging. A four-hour hearing is ~500 segments and, with per-word
 * ASR timing, several MB of JSON: far past what an MCP client will put in a
 * model's context (Claude Code caps a tool result near 25k tokens; claude.ai
 * truncates or errors). So the tool serves a WINDOW of segments, word timing
 * only on request, and says where the next window starts.
 */
export const TRANSCRIPT_DEFAULT_MAX_SEGMENTS = 100
export const TRANSCRIPT_MAX_SEGMENTS = 300

export type TranscriptPage = {
  startSegment: number
  maxSegments: number
  includeWords: boolean
}

/**
 * Said on every provisional transcript, so a client quoting it says what it is.
 * The media API serves the live capture's text when SLIQ reports a hearing ended,
 * before the archive recording lands, and withholds video and audio meanwhile.
 */
export const PROVISIONAL_TRANSCRIPT_NOTE =
  'Provisional transcript from the live capture, published when the hearing ended. ' +
  'Timestamps run on the live-capture clock and there is no video yet; speakers are ' +
  'unnamed. The archive transcript replaces it under the same hearing_id, usually ' +
  'within an hour. Say it is provisional when you quote it.'

function mcpHearingTranscript(t: HearingTranscript, page?: TranscriptPage) {
  const start = Math.max(0, page?.startSegment ?? 0)
  const max = Math.min(
    TRANSCRIPT_MAX_SEGMENTS,
    Math.max(1, page?.maxSegments ?? TRANSCRIPT_DEFAULT_MAX_SEGMENTS),
  )
  const includeWords = page?.includeWords ?? false
  const window = t.segments.slice(start, start + max)
  const next = start + window.length
  return {
    hearing_id: t.hearing_id,
    arkleg_hearing_id: t.arkleg_hearing_id,
    sliq_content_id: t.sliq_content_id ?? null,
    platform_scheduled_meeting_id: t.platform_scheduled_meeting_id ?? null,
    jurisdiction: t.jurisdiction ?? null,
    title: t.title,
    date: t.date,
    video_url: t.video_url ?? null,
    audio_url: t.audio_url ?? null,
    duration_ms: t.duration_ms,
    content_duration_ms: t.content_duration_ms ?? null,
    ingest_status: t.ingest_status,
    ...(typeof t.transcript_provisional === 'boolean'
      ? { transcript_provisional: t.transcript_provisional }
      : {}),
    ...(t.transcript_provisional === true ? { provisional: PROVISIONAL_TRANSCRIPT_NOTE } : {}),
    segment_count: t.segment_count,
    segments: window.map((seg) => mcpTranscriptSegment(seg, includeWords)),
    page: {
      start_segment: start,
      returned: window.length,
      total_segments: t.segments.length,
      next_start_segment: next < t.segments.length ? next : null,
      words_included: includeWords,
    },
    summary: { available: false as const, reason: RECAP_WITHHELD_REASON },
    hearing_header: {
      available: false as const,
      reason: HEARING_HEADER_UNAVAILABLE_REASON,
    },
  }
}

/**
 * ONE transcript search hit as the MCP publishes it.
 *
 * Same removals as a segment. Without this pick a client reassembles the
 * retired per-member reel out of `search_transcripts`, and a
 * `speaker_display_name` added to hits later ships the day it lands.
 */
function mcpTranscriptSearchHit(hit: TranscriptSearchHit) {
  return {
    hearing_id: hit.hearing_id,
    hearing_title: hit.hearing_title,
    hearing_date: hit.hearing_date,
    arkleg_hearing_id: hit.arkleg_hearing_id,
    platform_scheduled_meeting_id: hit.platform_scheduled_meeting_id ?? null,
    segment_idx: hit.segment_idx,
    start_ms: hit.start_ms,
    end_ms: hit.end_ms,
    text: hit.text,
    // Locally computed, not substrate-served: flags a mock/youth/training
    // recording so the model never presents it as real legislative business.
    official: !isLikelyNonOfficialHearing(hit.hearing_title),
  }
}

/**
 * ONE recorded-hearing discovery row as the MCP publishes it.
 *
 * Carries the discovery/navigation fields and drops the `summary` /
 * `summary_model` / `summary_generated_at` trio: the recap is withheld on the
 * transcript tool, and leaving it reachable on the DISCOVERY tool would simply
 * be a back door to the same prose. `has_summary` stays — a boolean saying a
 * recap exists in the substrate is not the recap.
 */
function mcpHearingSummaryRow(row: MediaHearingSummary) {
  return {
    hearing_id: row.hearing_id,
    arkleg_hearing_id: row.arkleg_hearing_id,
    platform_scheduled_meeting_id: row.platform_scheduled_meeting_id ?? null,
    arkleg_hearing_slug: row.arkleg_hearing_slug ?? null,
    title: row.title,
    date: row.date,
    ingest_status: row.ingest_status,
    duration_ms: row.duration_ms,
    content_duration_ms: row.content_duration_ms ?? null,
    segment_count: row.segment_count,
    has_transcript: row.has_transcript,
    ...(typeof row.transcript_provisional === 'boolean'
      ? { transcript_provisional: row.transcript_provisional }
      : {}),
    // Absent ≠ false. Both flags are optional ONLY for older media-api
    // deployments that predate them, so `?? false` would publish "no recap
    // exists" as a fact the substrate never stated — and would contradict
    // `get_hearing_ingestion_shape`, which omits them in exactly this case.
    // Omitting the key keeps "the substrate did not say" unspoken.
    ...(typeof row.has_summary === 'boolean' ? { has_summary: row.has_summary } : {}),
    ...(typeof row.has_moments === 'boolean' ? { has_moments: row.has_moments } : {}),
    official: !isLikelyNonOfficialHearing(row.title),
  }
}

/** Optional-positive-integer schema for `limit`-style params. */
const intRange = (min: number, max: number, about: string) =>
  z.number().int().min(min).max(max).optional().describe(about)

/**
 * The jurisdictions a media sweep may be scoped to. `ALL` is the media client's
 * own cross-state token, not a state — an unrecognized value is refused rather
 * than passed through, because the media server answers an unknown scope with an
 * EMPTY page, and an empty page reads as "not in the recorded archive": a typo
 * would be reported to the caller as a fact about the legislature.
 */
const MEDIA_JURISDICTIONS = ['AR', 'MS', 'ALL'] as const

/**
 * Every `IngestStatus` the media client declares. Frozen here so an unrecognized
 * status (an older/newer media deploy inventing one) can be NAMED rather than
 * laundered: `transcriptReady` returns false for anything it does not know, and
 * a confident `transcript_ready: false` about a status we cannot interpret is a
 * claim the substrate never made.
 *
 * Kept in lockstep with the client's union by `INGEST_STATUS_EXHAUSTIVE` below:
 * a frozen copy that silently fell behind would report a status the media client
 * DOES declare as unrecognized and drop the whole coverage block for it, which
 * is the same laundering wearing the opposite sign. `typecheck` is the guard,
 * not a reviewer noticing.
 */
const INGEST_STATUSES = [
  'pending',
  'downloading',
  'downloaded',
  'transcribing',
  'matched',
  'reviewed',
  'failed',
  'provisional',
] as const satisfies ReadonlyArray<IngestStatus>

/** `never` while the frozen list covers the union; the member name itself once
 *  it does not, so `typecheck` fails naming exactly what was added. Derived from
 *  the array above rather than hand-listed, so the guard cannot drift from the
 *  thing it guards. */
type MissingIngestStatus = Exclude<IngestStatus, (typeof INGEST_STATUSES)[number]>
const INGEST_STATUSES_ARE_EXHAUSTIVE: [MissingIngestStatus] extends [never]
  ? true
  : never = true
void INGEST_STATUSES_ARE_EXHAUSTIVE

/**
 * True when a caught error is the caller walking away rather than the substrate
 * failing. A cancelled request must NOT be converted into a cited answer with a
 * fabricated "the platform read failed" reason — the abort propagates so the
 * pipeline settles it as cancelled.
 */
function isAbort(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  const name = asRecord(err)?.name
  return name === 'AbortError' || name === 'TimeoutError'
}

/**
 * Caveat attached to every change-feed read. It says what the events are and
 * how far to trust them, and deliberately makes no claim about email: whether
 * alert email goes out is a per-person setting this tool cannot see.
 */
const CHANGE_FEED_COVERAGE_NOTE =
  'These are the alerts fired for the bills, committees and topics on the watch ' +
  'list. Alerts can miss or mis-time a change; verify anything decision-critical ' +
  'against the cited source.'

/**
 * `get_recent_changes` for a firm-linked credential. `firmKey` is the
 * server-resolved tenant id (see StatelegToolContext.firmKey); nothing the
 * client sent reaches the substrate path.
 */
async function firmRecentChanges(
  firmKey: string,
  a: Record<string, unknown>,
  signal: AbortSignal | undefined,
  ctx: StatelegToolContext,
) {
  if (!firmFeedConfigured()) {
    return {
      connected: false,
      detail:
        "Your firm's change feed is not turned on yet, so I can't read recent " +
        'changes. Ask your StateGov contact to turn it on.',
    }
  }
  const since = a.since as string | undefined
  const res = await listFirmChanges(
    firmKey,
    {
      cursor: a.cursor as string | undefined,
      limit: (a.limit as number | undefined) ?? 100,
      types: a.types as Array<string> | undefined,
      bill_id: a.bill_id as string | undefined,
      since,
    },
    signal,
    ctx?.clerkUserId,
  )

  if (res.watching.total === 0) {
    return {
      connected: true,
      watching: res.watching,
      summary: 'No bills or topics are on your watch list yet, so there are no changes to report.',
      events: [],
      next_cursor: null,
      has_more: false,
    }
  }

  // List names are a nicety: a failed lookup leaves them null, never fails the read.
  const listIds = [
    ...new Set(res.events.map((e) => e.watchlist_id).filter((id): id is string => !!id)),
  ]
  let names: ReadonlyMap<string, string> = new Map()
  if (listIds.length > 0 && ctx.watchlistNames) {
    try {
      names = await ctx.watchlistNames(listIds)
    } catch {
      names = new Map()
    }
  }

  const events = res.events.map((e) => ({
    event_type: e.event_type,
    bill: e.bill
      ? {
          bill_id: e.bill.bill_id,
          title: e.bill.title,
          status: e.bill.status,
          disposition: e.bill.disposition,
          session_code: e.bill.session_code,
        }
      : null,
    committee: e.committee
      ? { id: e.committee.id, name: e.committee.name, chamber: e.committee.chamber }
      : null,
    watch_list: e.watchlist_id ? (names.get(e.watchlist_id) ?? null) : null,
    occurred_at: e.created_at,
    details: e.payload,
    source: e.source_links,
  }))

  const n = events.length
  const window = since ? ` since ${since}` : ''
  return {
    connected: true,
    since: since ?? null,
    watching: res.watching,
    summary:
      n === 0
        ? `No changes on your firm's watch list${window}.`
        : `${n} change${n === 1 ? '' : 's'} on your firm's watch list${window}` +
          `${res.has_more ? ' (more available, page with next_cursor)' : ''}.`,
    events,
    next_cursor: res.next_cursor,
    has_more: res.has_more,
    coverage_note: CHANGE_FEED_COVERAGE_NOTE,
  }
}

/* ── Operator-hidden bills (stateleg-v2 W106E) ─────────────────────────────
 * The helpers live in `bill-visibility.ts` (shared with the workflow and
 * member tools); re-exported here for existing importers. */
export { getVisibleBill, listVisibleBills } from './bill-visibility'

/**
 * A bill id argument: a measure number ("HB1001") or a bill UUID. Anything
 * else (`.`, `..`, a sibling route name like `hidden`) is refused by the
 * schema; `billPath` checks again before any request.
 */
const billIdArg = () =>
  z
    .string()
    .trim()
    .max(64)
    .refine(isBillRef, { message: INVALID_BILL_REF_MESSAGE })
    .describe('Measure number like "HB1001" or the bill UUID')

export const TOOL_DEFS: ReadonlyArray<Readonly<ToolDef>> = [
  /* ── Bills ─────────────────────────────────────────────────────────────── */
  {
    name: 'search_bills',
    scope: 'commodity',
    title: 'Search bills',
    description:
      'Find Arkansas bills by title keyword and/or sponsor. Use to discover which ' +
      'filed bills touch a topic (the "hidden relevance" problem) or what a member ' +
      'sponsored. `q` is a case-insensitive substring match on the bill title (not ' +
      'full-text). Returns bill_id (e.g. "HB1001"), title, status, disposition, ' +
      'session, sponsor, and the ArkLeg PDF url. Call get_bill for full detail.',
    inputSchema: {
      q: z.string().optional().describe('Substring match on bill title'),
      session_code: z.string().optional().describe("ArkLeg session code, e.g. '2025R'"),
      chamber: z.enum(['H', 'S']).optional().describe("'H' (House) or 'S' (Senate)"),
      sponsor: z.string().optional().describe('Substring match on any sponsor full name'),
      limit: intRange(1, 200, 'Max results (default 50)'),
    },
    run: (a, signal) =>
      listVisibleBills(
        {
          q: a.q as string | undefined,
          session_code: a.session_code as string | undefined,
          chamber: a.chamber as 'H' | 'S' | undefined,
          sponsor: a.sponsor as string | undefined,
          limit: a.limit as number | undefined,
        },
        signal,
      ),
    provenance: (data) => billEntries('search_bills', recordsAt(data, 'bills')),
  },
  {
    name: 'get_bill',
    scope: 'commodity',
    title: 'Get bill detail',
    description:
      'Full detail for one bill: sponsors, the complete action history (use this to ' +
      'answer "did it pass / what happened to it"), amendments WITH status ' +
      '(filed/adopted/rejected/withdrawn — this is how you catch amendment drift), and ' +
      'the ArkLeg bill + amendment PDF urls for citation. Accepts a measure number ' +
      '("HB1001", optionally with session_code) or the bill UUID.',
    inputSchema: {
      bill_id: billIdArg(),
      session_code: z.string().optional().describe("ArkLeg session code, e.g. '2025R'"),
    },
    run: (a, signal) => {
      const bill = canonicalBillRef(a.bill_id)
      if (a.session_code === undefined) return getVisibleBill(bill, undefined, signal)
      const session = normalizeSession(a.session_code)
      if (!session) throw new Error('session_code must be a session code like 2027R.')
      return getVisibleBill(bill, session, signal)
    },
    // One entry for the measure. The amendment PDFs on the payload are not
    // separate source records here — the bill IS what was asked for, and
    // `source_type: 'amendment'` belongs to story 3.3, not to this contract.
    provenance: (data) => {
      const rec = asRecord(data)
      return rec ? billEntries('get_bill', [rec]) : []
    },
  },
  {
    name: 'get_bill_votes',
    scope: 'commodity',
    title: 'Get bill roll-call votes',
    description:
      'All recorded roll-call votes on a bill, with per-member positions. Use when the ' +
      'question is "who voted for/against" — a quote without the roll call is not the ' +
      'record. Position codes are politically distinct: Y=yea, N=nay, P=present, ' +
      'NV=non-voting (present but did not vote), E=excused. Never collapse NV/P/E into ' +
      '"abstain". Each vote carries the ArkLeg source_url for citation. Return raw counts ' +
      'and positions; do not editorialize.',
    inputSchema: {
      bill_id: billIdArg(),
      session_code: z.string().optional(),
    },
    // Gated on the bill record: a hidden bill's roll calls are refused with
    // this route's own 404, whether it was named by number or UUID.
    run: (a, signal) => {
      const billId = a.bill_id as string
      const sessionCode = a.session_code as string | undefined
      return readVisibleBillRoute(
        billId,
        billPath(billId, '/votes', sessionCode),
        () => getBillVotes(billId, sessionCode, signal),
        sessionCode,
        signal,
      )
    },
    provenance: (data) => voteEntries('get_bill_votes', recordsAt(data, 'votes')),
  },
  {
    name: 'get_bill_version_diff',
    // The `amendments` paid scope (AD-7). `get_bill` stays `commodity` and keeps
    // returning amendment status + PDF links unsplit: the DIFF is the paid
    // addition, not a relocation of what already worked for free.
    scope: 'amendments',
    title: 'Diff two bill versions',
    description:
      'The exact line-by-line redline between two published text versions of one bill ' +
      '(Introduced vs Engrossed, Engrossed vs Enrolled, …) — computed substrate-side, ' +
      'not by you. Use it to answer "what did the amendment actually change", where ' +
      'amendment STATUS from get_bill is not enough. Get the pair of doc_id values from ' +
      "get_bill's `versions` array (only entries with has_text:true are diffable), " +
      'oldest as from_doc. `result.segments` are ordered blocks with op ' +
      '(equal/insert/delete/replace) plus the old and new lines, and `summary` counts ' +
      'lines added/removed/changed. Quote the lines; do not paraphrase them as if you ' +
      'had read the bill. When `result.available` is false the pair CANNOT be diffed ' +
      '(the reason says why — a version we do not hold, text never extracted, a scanned ' +
      'document, or the same version twice): that is a real answer — relay the reason ' +
      'plainly and NEVER describe changes you did not receive, and never read an absent ' +
      'diff as "nothing changed". ORDER MATTERS: the redline is computed from from_doc ' +
      'TO to_doc, so passing them backwards reports every addition as a deletion. If ' +
      '`result.pair_order_warning` is set, the filed dates say the pair was passed in ' +
      'reverse — re-call with them swapped rather than describing the redline in hand. ' +
      'Requires the paid `amendments` scope: a free credential gets scope_not_in_tier, ' +
      'which is a billing answer and not worth retrying.',
    inputSchema: {
      bill_id: billIdArg(),
      // NOT `intRange`, which is optional-only — both doc ids are REQUIRED. The
      // bound is OURS, not the substrate's (it accepts any int64 and answers an
      // unknown-but-plausible id with the honest `version_not_found`): a doc id
      // outside this range cannot exist, so refusing it at the schema costs the
      // caller nothing and spends no metered upstream call.
      from_doc: z
        .number()
        .int()
        .min(1)
        .max(2147483647)
        .describe('LegiScan doc_id of the EARLIER version (from get_bill.versions)'),
      to_doc: z
        .number()
        .int()
        .min(1)
        .max(2147483647)
        .describe('LegiScan doc_id of the LATER version (from get_bill.versions)'),
      session_code: z.string().optional().describe("ArkLeg session code, e.g. '2025R'"),
    },
    run: async (a, signal) => {
      const billId = a.bill_id as string
      const fromDoc = a.from_doc as number
      const toDoc = a.to_doc as number
      const sessionCode = a.session_code as string | undefined
      // No try/catch. An unknown bill 404s here and stays a metered tool
      // failure (`service_unavailable`), exactly like `get_bill` — swallowing a
      // thrown substrate error into a fabricated `available: false` would tell
      // the caller "we cannot diff these versions" when the truth is "we never
      // reached the substrate", which are different facts.
      // Gated on the bill record like get_bill_votes: a hidden bill gets this
      // route's own 404.
      const diff = await readVisibleBillRoute(
        billId,
        billDiffPath(billId, fromDoc, toDoc, sessionCode),
        () => getBillDiff(billId, fromDoc, toDoc, sessionCode, signal),
        sessionCode,
        signal,
      )
      // The arguments are echoed so a client holding only the result can tell
      // which pair it describes — the substrate's envelope does not repeat the
      // measure number. They are ECHO ONLY: nothing downstream cites them.
      const echo = {
        bill_id: billId,
        session_code: sessionCode ?? null,
        from_doc: fromDoc,
        to_doc: toDoc,
      }
      // `diff?.` throughout the unavailable branch: a 200 with a JSON `null` body
      // reaches here as null, and reading `.reason` off it would turn an honest
      // "no redline" into a metered `service_unavailable` failure.
      if (!isAvailableBillDiff(diff)) {
        // Unavailability is a successful RESULT, never an empty diff. The
        // substrate's own reason and message are relayed verbatim; the payload
        // halves are pinned null so no consumer can read `[]` as "nothing
        // changed". The message fallback covers the shape where the substrate
        // said neither (an older deploy, a null body).
        return {
          ...diff,
          ...echo,
          available: false,
          reason: diff?.reason ?? null,
          // `|| ` on a TRIMMED message, not `?? `: a substrate `message` of `''`
          // (or all whitespace) is not an explanation, and `??` would make it the
          // caller's entire account of why there is no redline — while
          // `provenance` below reads the same field through `str()`, which
          // rejects blank and falls back to a real sentence. Two rules for
          // "usable message" in one response is the contradiction this envelope
          // exists to prevent; the reader panel already decided it this way.
          message:
            diff?.message?.trim() ||
            diffUnavailableSentence(diff?.reason) ||
            'The substrate returned no diff payload for this version pair, so ' +
              'there is no redline to report. Do not read this as "nothing changed".',
          summary: null,
          segments: null,
          pair_order_warning: null,
        }
      }
      if (diff.segments.length === 0) {
        // An available diff with zero segments is not "identical versions" —
        // the substrate's own contract says an available diff always carries a
        // payload, so an empty list is a substrate anomaly. Reporting it as a
        // clean success would be the exact lie this envelope exists to prevent:
        // "nothing changed" is a claim about the bill, and nobody made it.
        // `reason` stays null because this is not one of the substrate's five
        // enumerated facts.
        return {
          ...diff,
          ...echo,
          available: false,
          reason: null,
          message:
            'The substrate reported this comparison as available but returned no ' +
            'diff segments, so there is no redline to report. This is NOT a ' +
            'statement that the two versions are identical.',
          summary: null,
          segments: null,
          pair_order_warning: null,
        }
      }
      // IDENTIFIED, not merely present. `diffVersionEntry` treats a ref whose
      // `doc_id` is missing, 0 or negative as unidentified, so asking `asRecord`
      // here let two present-but-unidentified refs through — shipping a metered
      // `available: true` success carrying real redline lines whose provenance is
      // two `unavailable` entries and zero citable documents. The guard has to
      // express the SAME identity rule provenance applies, or it does not close
      // the state it was written to close.
      if (!isIdentifiedDiffSide(diff.from_version) && !isIdentifiedDiffSide(diff.to_version)) {
        // A payload with segments but NEITHER side resolved would ship a metered
        // success carrying real redline lines and not one citable document —
        // provenance would be two `unavailable` entries under a delivered diff.
        // That is the single state the AD-9 envelope exists to make impossible:
        // if nothing can be opened, the answer is not "here is the redline".
        return {
          ...diff,
          ...echo,
          available: false,
          reason: null,
          message:
            'The substrate returned diff segments but identified neither compared ' +
            'version, so there is no document to cite the redline against. This is ' +
            'NOT a statement that the two versions are identical.',
          summary: null,
          segments: null,
          pair_order_warning: null,
        }
      }
      // `available: true` explicitly rather than relying on the spread: the
      // guard tolerates a deploy that predates the field, and a result whose
      // `available` key was `undefined` would be DROPPED by JSON.stringify —
      // leaving the documented envelope key missing on a success. `message` is
      // pinned null with `reason` for the same reason they travel together on the
      // substrate: an unavailability sentence riding on a delivered redline would
      // read as a caveat about the diff the caller just got.
      return {
        ...diff,
        ...echo,
        available: true,
        reason: null,
        message: null,
        pair_order_warning: reversedPairWarning(diff.from_version, diff.to_version),
      }
    },
    provenance: (data) => {
      const rec = asRecord(data)
      if (!rec) return []
      if (rec.available !== true) {
        // ONE entry for the comparison that could not be made. The id names the
        // requested PAIR — descriptive only, and paired with `locator: null`, so
        // nothing here claims a document exists or is openable. (Contrast the
        // available branch, where every locator is a stored column.)
        const from = int(rec, 'from_doc')
        const to = int(rec, 'to_doc')
        const pairEntry = unavailable(
          from !== null && to !== null
            ? `doc:${from}->doc:${to}`
            : // NOT `#0`: an unidentified FROM side is already
              // `get_bill_version_diff#0` (`diffVersionEntry(..., 0, …)`), and two
              // entries sharing one source_id silently collapse in any client
              // that keys citations by id — the collision this contract refuses
              // everywhere else (see `citedTranscript`).
              'get_bill_version_diff#pair',
          'bill_version',
          str(rec, 'message') ??
            diffUnavailableSentence(str(rec, 'reason')) ??
            'No redline is available for this version pair, so there is no ' +
              'compared document to cite.',
        )
        // A side the substrate DID resolve still rides on the payload with its
        // stored ArkLeg link (the anomaly branches keep the refs the substrate
        // sent), and an uncited URL sitting in a result whose provenance says
        // "nothing to cite" is exactly the contradiction this envelope exists to
        // prevent. So each present ref is cited on its own terms; the pair entry
        // above still carries the reason the COMPARISON could not be made.
        const sides = [asRecord(rec.from_version), asRecord(rec.to_version)]
          .map((ref, i) => (ref ? diffVersionEntry('get_bill_version_diff', i, ref) : null))
          .filter((e): e is McpProvenanceEntry => e !== null)
        // Deduped by `source_id`, exactly as the available branch collapses two
        // sides that are one document. This branch reaches the same state (an
        // unavailable envelope still carries whatever refs the substrate sent, and
        // `same_version` means both sides ARE one doc_id), and two entries sharing
        // an id silently collapse in any client keying citations by id.
        const seen = new Set<string>()
        const uniqueSides = sides.filter((e) => {
          if (seen.has(e.source_id)) return false
          seen.add(e.source_id)
          return true
        })
        return [pairEntry, ...uniqueSides]
      }
      // One entry PER SIDE: a redline cites two documents, and collapsing them
      // into one entry would lose which stage was compared.
      const fromRef = asRecord(rec.from_version)
      const toRef = asRecord(rec.to_version)
      const fromEntry = diffVersionEntry('get_bill_version_diff', 0, fromRef)
      const toEntry = diffVersionEntry('get_bill_version_diff', 1, toRef)
      // Unless both sides ARE one document. `doc_id`s are the identity here, so
      // two sides carrying the same one (a substrate anomaly — `same_version` is
      // meant to be an unavailable reason, not an available diff) would emit two
      // entries under one `source_id`, which is precisely the collapse the
      // `bill_version` type was added to prevent. One document, one entry.
      if (fromEntry.source_id === toEntry.source_id) return [fromEntry]
      return [fromEntry, toEntry]
    },
  },

  /* ── Legislators ───────────────────────────────────────────────────────── */
  {
    name: 'resolve_legislator',
    scope: 'commodity',
    title: 'Resolve a legislator by name',
    description:
      'Resolve a legislator name to a canonical legislator_id (+ chamber, party, ' +
      'district) for disambiguation (e.g. there can be two members with the same ' +
      'surname). ALWAYS call this first to get a legislator_id before calling ' +
      'get_legislator_votes or get_legislator_sponsored_bills. ' +
      'Returns all matches and a `best` id (exact full-name match if present, else the ' +
      'top match). If multiple plausible matches, ask the user which one rather than guessing.',
    inputSchema: {
      name: z.string().min(1).describe('Legislator name or partial name'),
    },
    run: async (a, signal) => {
      const q = String(a.name ?? '').trim()
      const matches = await listLegislators({ q, limit: 10 }, signal)
      const exact = matches.find((m) => m.full_name.toLowerCase() === q.toLowerCase())
      return {
        query: q,
        match_count: matches.length,
        best: (exact ?? matches[0])?.id ?? null,
        matches: matches.map((m) => ({
          legislator_id: m.id,
          full_name: m.full_name,
          chamber: m.chamber,
          party: m.party,
          district: m.district,
        })),
      }
    },
    // No public ArkLeg member URL exists on the substrate record, so the
    // platform legislator path is the citation — not a guessed arkleg member
    // page built from the id.
    provenance: (data) =>
      recordsAt(data, 'matches').map((m, i) => {
        const id = str(m, 'legislator_id')
        if (!id) return unidentified('resolve_legislator', i, 'legislator', 'legislator_id')
        return cited(id, 'legislator', P.legislator(id))
      }),
  },
  {
    name: 'get_legislator_sponsored_bills',
    scope: 'commodity',
    title: 'Get bills a legislator sponsored',
    description:
      'The bills a legislator sponsored or co-sponsored, with status and sponsor role. ' +
      'Pass a legislator_id from resolve_legislator (the member UUID or arkleg_member_id). ' +
      'Optionally filter by session.',
    inputSchema: {
      legislator_id: z.string().describe('legislator_id from resolve_legislator'),
      session_code: z.string().optional(),
    },
    run: async (a, signal) => {
      const [detail, hidden] = await Promise.all([getLegislator(a.legislator_id as string, signal), hiddenBillRefs(signal)])
      const sessionCode = a.session_code as string | undefined
      // Operator-hidden bills (W106E) never reach the list or the count.
      const visible = (Array.isArray(detail.bills) ? detail.bills : []).filter((b) => !billIsHidden(b, hidden))
      const bills = sessionCode
        ? visible.filter((b) => b.session_code === sessionCode)
        : visible
      return {
        legislator_id: detail.id,
        full_name: detail.full_name,
        chamber: detail.chamber,
        party: detail.party,
        district: detail.district,
        bill_count: bills.length,
        bills,
      }
    },
    // The member is the SUBJECT and is cited first — the payload asserts their
    // name, party, chamber and district even when the session filter leaves
    // `bills` empty. `LegislatorBill` rows carry no pdf_url, so the bills always
    // resolve to the bill record path; the URL branch simply never fires here.
    provenance: (data) => [
      ...subjectEntries(
        'get_legislator_sponsored_bills',
        data,
        'legislator_id',
        'legislator',
        P.legislator,
      ),
      ...billEntries('get_legislator_sponsored_bills', recordsAt(data, 'bills')),
    ],
  },
  {
    name: 'get_legislator_votes',
    scope: 'commodity',
    title: "Get a legislator's roll-call history",
    description:
      "A legislator's recorded roll-call votes across bills (most recent first), each " +
      'with the bill, the chamber tally, the member position (Y/N/P/NV/E — keep these ' +
      'distinct), and the ArkLeg source_url. Pass a legislator_id from resolve_legislator. ' +
      "This is how you ground a member's posture in their actual votes, not just their words. " +
      'Return the record; do not characterize it.',
    inputSchema: {
      legislator_id: z.string().describe('legislator_id from resolve_legislator'),
      session_code: z.string().optional(),
      limit: intRange(1, 500, 'Max votes (default 200)'),
    },
    run: async (a, signal) => {
      const [res, hidden] = await Promise.all([
        getLegislatorVotes(
          a.legislator_id as string,
          {
            session_code: a.session_code as string | undefined,
            limit: a.limit as number | undefined,
          },
          signal,
        ),
        hiddenBillRefs(signal),
      ])
      // Roll calls on an operator-hidden bill (W106E) are left out.
      const rows = Array.isArray(res?.votes) ? res.votes : null
      if (!rows) return res
      const votes = rows.filter((v) => !billIsHidden({ bill_id: v.bill_id, session_code: v.session_code, title: v.bill_title }, hidden))
      return votes.length === rows.length ? res : { ...res, votes }
    },
    provenance: (data) => voteEntries('get_legislator_votes', recordsAt(data, 'votes')),
  },
  {
    name: 'get_legislator_quotes',
    scope: 'transcripts',
    title: "Get a legislator's hearing quotes (RETIRED)",
    description:
      'RETIRED at server 3.0.0 — this tool no longer returns quotes and never ' +
      'reads the substrate. Every call answers `{ available: false, reason }`. ' +
      'Speaker attribution is hearing-level, never turn-level: the record proves ' +
      'who held an office or was scheduled to appear, not who spoke in a given ' +
      'turn, so a per-legislator quote reel cannot be assembled honestly. Do NOT ' +
      'work around it by filtering transcripts by name — the names are gone from ' +
      'transcript output for the same reason. Use search_transcripts for verbatim ' +
      'timestamped text, and attribute it to the HEARING, not to a member. The ' +
      'tool stays registered so a pinned client gets an explained refusal rather ' +
      'than an unknown-tool error; the call is still metered like any other.',
    inputSchema: {
      // The SHAPE is preserved so a pinned client's existing call still
      // validates and gets the explained refusal. The PROSE is not: a parameter
      // documented as capping a quote count would read as live behaviour
      // contradicting the RETIRED description above.
      legislator_id: z.string().describe('Ignored — the tool refuses every call (RETIRED)'),
      limit: intRange(1, 50, 'Ignored — the tool refuses every call (RETIRED)'),
    },
    // Network-free on purpose: the answer does not depend on the substrate, and
    // a retired tool that still hit media-api would keep costing a read to say
    // no. `Promise.resolve` rather than `async`, which trips `require-await`.
    run: () =>
      Promise.resolve({
        available: false,
        reason: QUOTES_RETIRED_REASON,
      }),
    // One unavailable entry, not the member's record path. Nothing was read, so
    // there is no source record this response came from — citing the legislator
    // would imply a lookup that never happened. AD-9 still holds: the array is
    // non-empty and says why it is empty of citations.
    provenance: () => [
      unavailable('get_legislator_quotes#retired', 'legislator', QUOTES_RETIRED_REASON),
    ],
  },

  /* ── Hearings — scheduled / upcoming (platform-api) ────────────────────── */
  {
    name: 'list_upcoming_hearings',
    scope: 'calendars',
    title: 'List upcoming committee hearings',
    description:
      'Upcoming scheduled committee meetings with their committee, location, and the ' +
      'bills on each agenda. Use for "what is moving / being heard next" and calendar ' +
      'questions — this is FORWARD-looking (the next 14 days), unlike list_recent_hearings ' +
      'which is recorded/past. These are platform "meeting" ids; pass a meeting_id to ' +
      'get_hearing_agenda for the agenda PDF + full item list. (A meeting_id is NOT a ' +
      'media hearing_id.)',
    inputSchema: {
      chamber: z.enum(['H', 'S', 'J']).optional().describe("'H', 'S', or 'J' (joint)"),
      limit: intRange(1, 200, 'Max meetings (default 50)'),
    },
    run: (a, signal) =>
      listHearings(
        {
          upcoming: true,
          chamber: a.chamber as 'H' | 'S' | 'J' | undefined,
          limit: a.limit as number | undefined,
        },
        signal,
      ),
    // The list shape (`HearingSummary`) has no agenda_pdf_url — only the detail
    // does — so these cite the platform meeting record.
    provenance: (data) =>
      recordsAt(data, 'hearings').map((h, i) => {
        const id = str(h, 'id')
        if (!id) return unidentified('list_upcoming_hearings', i, 'hearing', 'id')
        return cited(id, 'hearing', P.hearing(id))
      }),
  },
  {
    name: 'get_hearing_agenda',
    scope: 'calendars',
    title: 'Get a scheduled hearing agenda',
    description:
      'Full agenda for one scheduled committee meeting: ordered agenda items, the bills ' +
      'on it, committee, location, and the agenda PDF url for citation. Pass a platform ' +
      'meeting_id (from list_upcoming_hearings). This is the SCHEDULED agenda, not a ' +
      'transcript — use get_hearing_transcript (with a media hearing_id) for what was said.',
    inputSchema: {
      meeting_id: z.string().describe('Platform scheduled-meeting id (UUID or arkleg meeting id)'),
    },
    run: (a, signal) => getHearing(a.meeting_id as string, signal),
    provenance: (data) => {
      const rec = asRecord(data)
      if (!rec) return []
      const id = str(rec, 'id')
      if (!id) return [unidentified('get_hearing_agenda', 0, 'hearing', 'id')]
      return [
        cited(id, 'hearing', preferUrl(str(rec, 'agenda_pdf_url'), P.hearing(id))),
      ]
    },
  },

  /* ── Hearings — recorded transcripts (media-api) ───────────────────────── */
  {
    name: 'list_recent_hearings',
    scope: 'transcripts',
    title: 'List recently recorded hearings',
    description:
      'Recently recorded/transcribed hearings (most recent first), with transcript ' +
      'availability. Use to find a media hearing_id to pass to get_hearing_transcript. ' +
      'IMPORTANT — coverage is incomplete: this lists ONLY hearings that have been recorded ' +
      'AND transcribed; many recent committee meetings are not here yet. If a hearing the user ' +
      "asks about is not in this list, tell them plainly it isn't in the recorded archive yet — " +
      'do NOT guess, fabricate a summary, or imply you reviewed it. ' +
      'These are media "hearing" ids (distinct from platform meeting ids). Filter by ' +
      "ingest status if needed ('matched' or 'reviewed' mean the transcript is ready). " +
      'A row with `transcript_provisional: true` holds the live capture\'s provisional text, ' +
      'readable now and replaced by the archive transcript under the same hearing_id. ' +
      'Each row carries `official`: when false, the recording is NOT real Arkansas General ' +
      'Assembly business (a mock legislature like Boys State, a youth/model-government ' +
      'program, or a training). You can still use it — just label it as non-official up front ' +
      "and don't present its bills/votes/participants as real enacted legislation.",
    inputSchema: {
      limit: intRange(1, 200, 'Max hearings (default 50)'),
      status: z
        .string()
        .optional()
        .describe("Ingest status filter, e.g. 'matched' or 'reviewed'"),
    },
    run: async (a, signal) => {
      const res = await listMediaHearings(
        {
          limit: a.limit as number | undefined,
          status: a.status as IngestStatus | undefined,
        },
        signal,
      )
      return {
        total: res.total,
        hearings: res.hearings.map(mcpHearingSummaryRow),
      }
    },
    // A media hearing's only record path in any client here is its transcript,
    // so a recording that has not been transcribed yet reports unavailable
    // rather than pointing at an endpoint that would 404.
    provenance: (data) =>
      recordsAt(data, 'hearings').map((h, i) => {
        const id = str(h, 'hearing_id')
        if (!id) return unidentified('list_recent_hearings', i, 'hearing', 'hearing_id')
        // `has_transcript` alone is not readiness. A row can carry a transcript
        // that is still `pending` or `failed`, and the media transcript read
        // 404s on those — `transcriptReady` is the same gate the quote scan
        // above uses before calling `getHearingTranscript`. Citing a path that
        // would 404 is worse than saying plainly that nothing is openable yet.
        const ingestStatus = str(h, 'ingest_status')
        if (
          h.has_transcript !== true ||
          !ingestStatus ||
          !transcriptReady(ingestStatus as IngestStatus, h.transcript_provisional === true)
        ) {
          return unavailable(
            id,
            'hearing',
            'This recording has no ready transcript yet, so there is no ' +
              'transcript record to open for it.',
          )
        }
        return cited(id, 'hearing', P.mediaTranscript(id))
      }),
  },
  {
    name: 'get_hearing_transcript',
    scope: 'transcripts',
    title: 'Get a hearing transcript',
    description:
      'The verbatim transcript of one recorded hearing, served in pages: ordered segments with ' +
      'timestamp (start_ms/end_ms), text, and an opaque ' +
      '`diarization_label` voice-cluster tag. Segments carry NO SPEAKER NAME (server ' +
      '3.0.0): attribution is hearing-level, never turn-level, so never attribute a ' +
      'segment to a named member — the label distinguishes one voice from another and ' +
      'identifies nobody. `hearing_header` (who presided or presented) and `summary` ' +
      '(the AI recap) both answer `{ available: false, reason }` — relay the reason, do ' +
      'not fill the gap. Pass EITHER a media hearing_id (from ' +
      'list_recent_hearings/search_transcripts) OR a platform meeting_id (from ' +
      'list_upcoming_hearings/get_recent_changes/get_hearing_agenda) — the tool resolves ' +
      'either to the recorded transcript, so you do not have to convert ids yourself. Cite by ' +
      'hearing title, date, and [timestamp]. If no transcript exists for that id, `result` is ' +
      '`{ available: false, reason }` — relay that to the user plainly (the hearing has not been ' +
      'recorded/transcribed yet) and do NOT fabricate a summary, participants, or votes. The ' +
      '`result` carries `official`: when false this is NOT a real AR legislative proceeding ' +
      '(mock/youth/training recording) — still summarize it if asked, but label it as ' +
      "non-official up front and don't present its content as real legislation. PAGING: " +
      'returns up to max_segments (default 100) starting at start_segment; ' +
      '`page.next_start_segment` is where the next page starts (null at the end). Word ' +
      'timing is omitted unless include_words is true. To find a moment, prefer ' +
      'search_transcripts, then page to its segment_idx. When `transcript_provisional` is true ' +
      'the text is the live capture, published when the hearing ended: relay `provisional` ' +
      'and say the transcript is provisional when you quote it.',
    inputSchema: {
      hearing_id: z
        .string()
        .describe('A media hearing id OR a platform meeting id — either is resolved to the transcript'),
      start_segment: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe('First segment index to return (default 0). Use page.next_start_segment to continue.'),
      max_segments: intRange(
        1,
        TRANSCRIPT_MAX_SEGMENTS,
        `Segments per page (default ${TRANSCRIPT_DEFAULT_MAX_SEGMENTS}, max ${TRANSCRIPT_MAX_SEGMENTS})`,
      ),
      include_words: z
        .boolean()
        .optional()
        .describe('Include per-word ASR timing (large; default false)'),
    },
    run: async (a, signal) => {
      const hearingId = a.hearing_id as string
      const page: TranscriptPage = {
        startSegment: (a.start_segment as number | undefined) ?? 0,
        maxSegments: (a.max_segments as number | undefined) ?? TRANSCRIPT_DEFAULT_MAX_SEGMENTS,
        includeWords: (a.include_words as boolean | undefined) ?? false,
      }
      try {
        const t = await resolveHearingTranscript(hearingId, signal)
        // A row can exist with no usable segments (recorded but not transcribed).
        if (t.segments.length === 0) {
          return {
            available: false,
            hearing_id: hearingId,
            title: t.title,
            reason:
              'This hearing has been recorded but not transcribed yet — there are no transcript ' +
              "segments. Tell the user plainly it isn't available yet; do not fabricate its contents.",
          }
        }
        return {
          ...mcpHearingTranscript(t, page),
          available: true,
          official: !isLikelyNonOfficialHearing(t.title),
        }
      } catch {
        // Honest gap, not a crash: most recent committee meetings simply are not in
        // the media archive yet. Return an explicit unavailable signal so the agent
        // SAYS SO rather than erroring out or returning nothing.
        return {
          available: false,
          hearing_id: hearingId,
          reason:
            'No transcript is available for that hearing — it has not been recorded or ' +
            'transcribed in the media archive yet. Tell the user plainly that this hearing ' +
            "isn't available yet; do not fabricate a summary, participants, or votes.",
        }
      }
    },
    provenance: (data) => {
      const rec = asRecord(data)
      if (!rec) return []
      const hearingId = str(rec, 'hearing_id')
      // Both `available: false` branches keep the envelope and answer with a
      // single unavailable entry naming the hearing — an envelope is never
      // omitted, and the tool's own reason is already the honest explanation.
      if (rec.available !== true) {
        return [
          unavailable(
            hearingId ?? 'get_hearing_transcript#0',
            'hearing',
            str(rec, 'reason') ??
              'No transcript is available for this hearing in the media archive.',
          ),
        ]
      }
      // The deferred chair / presenting-sponsor header, said out loud. It rides
      // EVERY `available: true` branch below — an invariant a client can rely on
      // is worth more than one that holds on the happy path only.
      const headerEntry = unavailable(
        `${hearingId ?? 'get_hearing_transcript#0'}#hearing_header`,
        'hearing',
        HEARING_HEADER_UNAVAILABLE_REASON,
      )
      if (!hearingId) {
        return [
          unidentified('get_hearing_transcript', 0, 'hearing', 'hearing_id'),
          headerEntry,
        ]
      }
      // ONE entry for the transcript as a whole, anchored at its first segment.
      // Per-segment entries would double a multi-thousand-segment payload to say
      // the same thing the segments already carry (each has its own start_ms).
      const segments = recordsAt(rec, 'segments')
      // The FIRST SEGMENT THAT CARRIES A TIMESTAMP, not segment[0]. A single
      // untimed leading segment (a header row, a pre-roll note) is not a reason
      // to report a fully transcribed hearing as unanchorable — the anchor just
      // sits a little later, and it is still a real timestamp the record states.
      const anchor = segments.find((s) => int(s, 'start_ms') !== null) ?? null
      const startMs = anchor ? int(anchor, 'start_ms') : null
      // NOT `?? 0`. A start_ms of 0 is a positive claim that the cited moment is
      // at the very start of the recording, and a record with no usable
      // timestamp never said that — inventing the anchor would send a reader to
      // a moment nobody asserted. Say the anchor is missing instead.
      if (startMs === null) {
        return [
          unavailable(
            hearingId,
            'hearing',
            'No segment of this transcript carries a usable start_ms, so there ' +
              'is no timestamp to anchor a citation to. Cite the hearing by ' +
              'title and date instead of a moment inside it.',
          ),
          headerEntry,
        ]
      }
      return [
        citedTranscript(
          hearingId,
          startMs,
          preferUrl(str(rec, 'video_url'), P.mediaTranscript(hearingId)),
        ),
        headerEntry,
      ]
    },
  },
  {
    name: 'search_transcripts',
    scope: 'transcripts',
    title: 'Search hearing transcripts',
    description:
      'Keyword search across all hearing transcripts. Returns cited segments (hearing ' +
      'title/date, timestamp, text) with NO SPEAKER NAME — attribution is hearing-level, ' +
      'never turn-level (server 3.0.0), so cite the hearing and the moment, never a ' +
      'member. IMPORTANT: this ' +
      'is a CONTIGUOUS-PHRASE substring match (ILIKE), NOT bag-of-words — search a short ' +
      'exact phrase ("dispensing fee"), not a long natural-language question, and try a ' +
      'few phrasings if the first is thin. `q` must be at least 2 characters.',
    inputSchema: {
      q: z.string().min(2).describe('Exact contiguous phrase to find (>= 2 chars)'),
      limit: intRange(1, 100, 'Max hits (default 50)'),
    },
    run: async (a, signal) => {
      const res = await searchTranscripts(
        a.q as string,
        (a.limit as number | undefined) ?? 50,
        signal,
      )
      // The pick also tags each hit's source (`official`) so the model never
      // treats a mock/youth recording (e.g. Boys State) as a real proceeding.
      return {
        query: res.query,
        total: res.total,
        hits: res.hits.map(mcpTranscriptSearchHit),
      }
    },
    provenance: (data) => transcriptEntries('search_transcripts', recordsAt(data, 'hits')),
  },

  /* ── Proactive / research ──────────────────────────────────────────────── */
  {
    name: 'get_anomalies',
    scope: 'changes',
    title: 'Get legislative anomalies',
    description:
      'Feed of unusual legislative behavior with a plain-English explainer and the ' +
      'resolved legislator/bill context: sponsor_surge (filing spikes), cosponsor_cluster ' +
      '(recurring sponsor blocks), voted_against_own_bill, voted_against_own_caucus. Use ' +
      'for proactive "what is noteworthy / worth a closer look" research. Filter by `rule` ' +
      'to focus. Surface the explainer as-is; it preserves the politically-meaningful ' +
      'distinctions (e.g. non-voting vs present vs excused).',
    inputSchema: {
      rule: z
        .string()
        .optional()
        .describe('Filter to one rule, e.g. "voted_against_own_caucus"'),
      limit: intRange(1, 200, 'Max anomalies (default 50)'),
    },
    run: (a, signal) =>
      listAnomalies(
        { rule: a.rule as string | undefined, limit: a.limit as number | undefined },
        signal,
      ),
    // The anomalies feed is a bare array with no per-row endpoint, so a row's
    // only citable handle is the bill it names. Sponsor-surge and
    // cosponsor-cluster rows name none — those say so.
    provenance: (data) =>
      asRecords(data).flatMap((a, i) => {
        const id = str(a, 'id')
        if (!id) return [unidentified('get_anomalies', i, 'anomaly', 'id')]
        // ONE ENTRY PER REFERENCED BILL. A cosponsor_cluster or
        // voted_against_own_caucus row routinely names several measures, and
        // citing only `bills[0]` left the rest of the claim unverifiable while
        // looking fully cited. The source_id pairs the anomaly with the measure
        // so the entries stay distinct; both halves are read off the record.
        const bills = Array.isArray(a.bills)
          ? a.bills
              .map(asRecord)
              .filter((b): b is Record<string, unknown> => b !== null)
          : []
        // A row can name the same measure twice (a cosponsor cluster spanning
        // two of its versions, say). `{anomaly}:{bill}` is then identical on
        // both, and one silently overwrites the other in an id-keyed client —
        // so the second mention is dropped rather than emitted as a twin.
        const seenBills = new Set<string>()
        const entries = bills.flatMap((b) => {
          const billId = str(b, 'bill_id')
          if (!billId || seenBills.has(billId)) return []
          seenBills.add(billId)
          return [cited(`${id}:${billId}`, 'anomaly', P.bill(billId, measureRef(b)))]
        })
        if (entries.length > 0) return entries
        return [
          unavailable(
            id,
            'anomaly',
            'This anomaly references no bill, and the anomalies feed has no ' +
              'per-row record path, so there is nothing to open for it.',
          ),
        ]
      }),
  },

  /* ── Committees / agenda differential ──────────────────────────────────── */
  {
    name: 'resolve_committee',
    scope: 'commodity',
    title: 'Resolve a committee by name',
    description:
      'Resolve a committee name (as seen on the calendar/agenda) to its canonical ' +
      'committee_id. Call this first to get the committee_id for ' +
      'get_committee_agenda_changes. If matched is false, retry with the official committee name.',
    inputSchema: {
      name: z.string().min(1).describe('Committee name, e.g. "House Public Health"'),
    },
    run: async (a, signal) => {
      try {
        return await resolveCommitteeAlias(a.name as string, signal)
      } catch (err) {
        if (!(err instanceof StatelegHttpError && err.lookupMiss === 'committee')) throw err
        return { matched: false, reason: 'No matching committee. Retry with the official committee name.' }
      }
    },
    provenance: (data) => asRecord(data)?.matched === false ? [] : committeeEntries('resolve_committee', data),
  },
  {
    name: 'get_committee_agenda_changes',
    // `calendars`, not `changes`, despite being a differential: an agenda
    // revision IS a calendar fact — it is what the published agenda for an
    // upcoming meeting now says versus what it said an hour ago. A builder
    // buying `calendars` is told they get agendas, hearing schedules AND
    // agenda revisions, so pricing this under `changes` sold that promise
    // short. Tier-neutral move: both scopes are Builder-only and neither is
    // in FREE_GRANT (story 3.4).
    scope: 'calendars',
    title: 'Get committee agenda changes (differential)',
    description:
      "What changed on a committee's UPCOMING agendas — bills ADDED or REMOVED between " +
      'the two most recent agenda snapshots of each meeting in the next N days (default 14). ' +
      'This is the "agenda differential": agendas can update minutes before a meeting, and ' +
      'this surfaces what moved. Pass a committee_id from resolve_committee. Returns each ' +
      'meeting with added/removed bills (measure number + title) + the detection time. ' +
      'Reorders are not surfaced (add/remove only).',
    inputSchema: {
      committee_id: z.string().describe('committee_id from resolve_committee'),
      days: intRange(1, 60, 'Forward horizon in days (default 14)'),
    },
    run: (a, signal) =>
      getCommitteeAgendaChanges(
        a.committee_id as string,
        { days: a.days as number | undefined },
        signal,
      ),
    // The committee is the SUBJECT and is cited first, so a quiet window with no
    // differentials still cites whose agenda was read. Each differential is then
    // identified by its meeting; its citable record is the committee's
    // agenda-changes feed the meeting was read from.
    provenance: (data) => {
      const rec = asRecord(data)
      if (!rec) return []
      const committeeId = str(rec, 'committee_id')
      // Only when the committee is named. An unnamed committee is already
      // reported per row below, and a subject `unidentified(...#0)` would share
      // a source_id with an unidentified FIRST ROW — two different records
      // colliding on one id is precisely what the contract must not emit.
      const subject = committeeId
        ? [cited(committeeId, 'committee', P.committee(committeeId))]
        : []
      const changes = recordsAt(rec, 'changes').map((c, i) => {
        const meetingId = str(c, 'meeting_id')
        if (!meetingId) {
          return unidentified('get_committee_agenda_changes', i, 'agenda_change', 'meeting_id')
        }
        if (!committeeId) {
          return unavailable(
            meetingId,
            'agenda_change',
            'The response does not name the committee these changes belong to, ' +
              'so the agenda-changes feed cannot be addressed.',
          )
        }
        return cited(
          meetingId,
          'agenda_change',
          P.committeeAgendaChanges(committeeId),
        )
      })
      return [...subject, ...changes]
    },
  },
  {
    name: 'get_committee_members',
    scope: 'commodity',
    title: 'Get committee members (roster)',
    description:
      "A committee's roster — its members with role (chair/co_chair/vice_chair/" +
      'member), chamber, party, and district. Use for "who sits on this committee" ' +
      'and to find members to reach (e.g. before a hearing). Pass a committee_id ' +
      'from resolve_committee (UUID or the ArkLeg committee id). Members are resolved ' +
      'from the official roster; anyone who can\'t be matched unambiguously is omitted ' +
      '(never guessed), so treat the list as high-confidence but not necessarily exhaustive.',
    inputSchema: {
      committee_id: z.string().describe('committee_id from resolve_committee'),
    },
    run: (a, signal) => getCommitteeMembers(a.committee_id as string, signal),
    provenance: (data) => committeeEntries('get_committee_members', data),
  },

  /* ── Proactive change feed ─────────────────────────────────────────────── */
  {
    name: 'get_recent_changes',
    scope: 'changes',
    title: 'Get recent changes on watched items',
    description:
      'What CHANGED on the watch list this credential\'s firm shares (bills, ' +
      'committees and topics), read from the canonical alert outbox, newest first. ' +
      'Every person at the firm sees the same list and the same feed. Each event ' +
      'carries the bill or committee it is about and a cited source link (ArkLeg ' +
      'bill page, agenda PDF or meeting document). Common event types: ' +
      'status_changed, sponsor_changed, vote_recorded, amendment_filed, ' +
      'hearing_scheduled, agenda_published, agenda_revised, document_added, ' +
      'topic_match (a new filing or document mentions a watched term). ' +
      'Optional `since` (ISO date) keeps events on or after that date; `bill_id` ' +
      'narrows to one measure; `types` restricts categories; `cursor` pages to ' +
      'OLDER events (if has_more is true, page with next_cursor for completeness). ' +
      '`watching` reports how many items the firm watches, so zero events with a ' +
      'non-empty watch list means nothing changed. Alerts can miss or mis-time a ' +
      'change, so tell the user to verify anything decision-critical against the ' +
      'cited source.',
    inputSchema: {
      since: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD')
        .optional()
        .describe('ISO date (YYYY-MM-DD); keep only events on/after this date'),
      bill_id: z
        .string()
        .max(32)
        .optional()
        .describe('Filter to a single measure number (e.g. "HB1001")'),
      types: z
        .array(z.string())
        .max(20)
        .optional()
        .describe('Restrict to these event types (e.g. ["amendment_filed","topic_match"])'),
      limit: intRange(1, 500, 'Max events to read (default 100)'),
      cursor: z
        .string()
        .optional()
        .describe('Opaque cursor from a prior call\'s next_cursor; omit for the first read'),
    },
    run: async (a, signal, ctx) => {
      // The FIRM feed is the product: one watch list per firm, shared by all
      // its members. `firmKey` comes only from the server-resolved principal
      // (the credential's subscription → tenant link), so one firm's
      // credential can never name another firm's feed.
      if (ctx?.privateFeedDenied) {
        return { connected: false, detail: 'Reconnect with an individual organization account.' }
      }
      if (ctx?.firmKey) return firmRecentChanges(ctx.firmKey, a, signal, ctx)

      // Legacy single-user path (/me/diff-events), for a deploy that injects a
      // per-user substrate token. Never re-derive changes from public endpoints.
      const personalAccount = ctx?.clerkUserId && !ctx.clerkOrgId
      const token = personalAccount ? undefined : (ctx?.meToken ?? process.env.STATELEG_ME_TOKEN)?.trim()
      if (!token) {
        return {
          connected: false,
          detail:
            'This credential is not linked to a firm account, so there is no ' +
            'watch list to report changes on. Ask your StateGov contact to link it.',
        }
      }

      const since = a.since as string | undefined
      const res = await listDiffEvents(
        token,
        {
          bill_id: a.bill_id as string | undefined,
          types: a.types as Array<string> | undefined,
          limit: (a.limit as number | undefined) ?? 100,
          cursor: a.cursor as string | undefined,
        },
        signal,
      )

      // The feed is ascending by seq (oldest→newest within a page). Apply the
      // optional `since` cutoff, then present newest-first for a readable digest.
      const filtered = since
        ? res.events.filter((e) => (e.created_at?.slice(0, 10) ?? '') >= since)
        : res.events
      const events = filtered
        .slice()
        .sort((x, y) => (y.created_at ?? '').localeCompare(x.created_at ?? ''))
        .map((e) => ({
          event_type: e.event_type,
          bill: e.bill
            ? {
                bill_id: e.bill.bill_id,
                title: e.bill.title,
                status: e.bill.status,
                disposition: e.bill.disposition,
                session_code: e.bill.session_code,
                tag: e.bill.tag,
              }
            : null,
          occurred_at: e.created_at,
          details: e.payload,
          source: e.source_links,
        }))

      return {
        connected: true,
        since: since ?? null,
        summary:
          `${events.length} change${events.length === 1 ? '' : 's'} on your watch list` +
          `${since ? ` since ${since}` : ''}` +
          `${res.has_more ? ' (more available, page with next_cursor)' : ''}.`,
        events,
        next_cursor: res.next_cursor,
        has_more: res.has_more,
        coverage_note: CHANGE_FEED_COVERAGE_NOTE,
      }
    },
    provenance: (data) => {
      const rec = asRecord(data)
      if (!rec) return []
      // The not-connected branch still gets an envelope: one unavailable entry
      // carrying the same honest explanation the caller sees.
      if (rec.connected !== true) {
        return [
          unavailable(
            'get_recent_changes:not_connected',
            'change_event',
            str(rec, 'detail') ??
              "This account's change feed is not connected, so no events were read.",
          ),
        ]
      }
      return recordsAt(rec, 'events').map((e, i) => {
        const bill = asRecord(e.bill)
        const billId = bill ? str(bill, 'bill_id') : null
        const committee = asRecord(e.committee)
        const committeeId = committee ? str(committee, 'id') : null
        // The outbox row's own id is not carried through the tool's mapped
        // shape, so identity is the (subject, type, time) triple that names the
        // event — all three read off the event itself, none invented. The row
        // INDEX disambiguates it: the triple is descriptive, not unique (a
        // single bill can fire two events of the same type at the same
        // timestamp — two amendments filed in one poll, say), and two entries
        // sharing a source_id would silently collapse in any client that keys
        // citations by id.
        const subject = billId ?? (committeeId ? `committee:${committeeId}` : null)
        const sourceId = subject
          ? `${subject}:${str(e, 'event_type') ?? 'event'}:${str(e, 'occurred_at') ?? 'unknown'}#${i}`
          : `get_recent_changes#${i}`
        const links = asRecord(e.source)
        const arklegUrl = links ? str(links, 'arkleg_bill_url') : null
        if (isAbsoluteHttpUrl(arklegUrl)) {
          return cited(sourceId, 'change_event', urlLocator(arklegUrl))
        }
        // An agenda or meeting document the emitter recorded on the event: the
        // substrate echoes it from the payload, so it is evidence, not a guess.
        const documentUrl = links ? str(links, 'document_url') : null
        if (isAbsoluteHttpUrl(documentUrl)) {
          return cited(sourceId, 'change_event', urlLocator(documentUrl))
        }
        // Preference order: the substrate's own public URL, then the record path
        // THE SUBSTRATE ITSELF returned for this event, then a path we compose.
        // `platform_bill_api` is strictly better evidence than composition — it
        // is the outbox saying where this event's bill record lives, rather than
        // us inferring it from a measure number.
        const supplied = links
          ? substrateSuppliedPath(str(links, 'platform_bill_api'))
          : null
        if (supplied) return cited(sourceId, 'change_event', supplied)
        if (billId) {
          return cited(sourceId, 'change_event', P.bill(billId, measureRef(bill)))
        }
        return unavailable(
          sourceId,
          'change_event',
          'This event is committee- or watchlist-scoped and names no measure, ' +
            'so the outbox carries no source link for it.',
        )
      })
    },
  },

  /* ── Ingestion shape (raw ArkLeg → normalized) ─────────────────────────────
   * `changes` IS the ingestion scope, so this sits with the change feed rather
   * than with the transcript tools it reads through: what a builder buys here is
   * the NORMALIZATION — the join keys that tie a raw ArkLeg meeting to a
   * recorded hearing to a platform scheduled meeting, plus how far that
   * recording got through ingest — not the transcript itself.
   *
   * Discovery deliberately stays out: `list_recent_hearings` already enumerates
   * the library, so this is a per-record lookup and nothing else.
   */
  {
    name: 'get_hearing_ingestion_shape',
    scope: 'changes',
    title: 'Get a hearing’s ingestion shape (join keys + ingest coverage)',
    description:
      'The normalized shape of ONE hearing: the join keys that link the four id ' +
      'schemes (media `hearing_id`, the raw ArkLeg `arkleg_hearing_id`, the ' +
      'deterministic `arkleg_hearing_slug`, and the platform ' +
      '`platform_scheduled_meeting_id`) plus how far the recording got through ' +
      'ingest (status, transcript/summary/moments readiness, segment count, ' +
      'durations) and the platform scheduled-meeting record it joins to. Pass ' +
      '`hearing_ref` as ANY of those four ids — the tool resolves whichever you ' +
      'have, so you never have to convert ids yourself. Use it to reconcile ' +
      'records across the two substrates, or to answer "is this hearing ' +
      'transcribed yet, and what does it link to". It does NOT return transcript ' +
      'text (use get_hearing_transcript) and does not enumerate hearings (use ' +
      'list_recent_hearings). Each block reports itself: a missing join key, an ' +
      'unreadable platform record, or an ingest record the substrate did not ' +
      'supply comes back as `{ available: false, reason }` rather than a null or ' +
      'a zero, so never read an absent block as "none". On durations, prefer ' +
      '`content_duration_ms`: `duration_ms` is the raw video length and includes ' +
      'the replayed copies on a dedup-flagged recording, so quoting it as the ' +
      'meeting length can overstate it.',
    inputSchema: {
      // `.min(1)` so the SDK refuses an empty ref before the call is ever
      // dispatched; the `run` guard below still stands, because whitespace is
      // non-empty to zod and is just as unresolvable.
      hearing_ref: z
        .string()
        .min(1)
        .describe(
          'Any hearing identifier: a media hearing_id, an arkleg_hearing_id, an ' +
            'arkleg_hearing_slug, or a platform_scheduled_meeting_id',
        ),
      // Left a free string rather than a `z.enum` so a lowercase 'ar' is
      // NORMALIZED instead of rejected as a schema error; the closed set is
      // enforced in `run` against MEDIA_JURISDICTIONS.
      jurisdiction: z
        .string()
        .optional()
        .describe("State to scan: 'AR', 'MS', or 'ALL' (the default, spans both)"),
    },
    run: async (a, signal) => {
      const ref = typeof a.hearing_ref === 'string' ? a.hearing_ref.trim() : ''
      // A blank ref matches every-or-nothing depending on how the scan is
      // written, so it is refused BEFORE any substrate call rather than swept
      // for: a full-library sweep to answer "nothing was asked" is cost with no
      // information.
      if (!ref) {
        return {
          available: false,
          reason:
            'No hearing reference was supplied, so there is nothing to resolve. ' +
            'Pass a media hearing_id, an arkleg_hearing_id, an arkleg_hearing_slug, ' +
            'or a platform_scheduled_meeting_id.',
        }
      }
      // Same default as `resolveHearingTranscript`: the media server defaults to
      // AR, so an unscoped scan would never see an MS recording and would report
      // a real hearing as unknown. Case is normalized rather than policed — a
      // lowercase 'ar' is obviously the state, not a different question.
      const jurisdiction =
        (typeof a.jurisdiction === 'string' ? a.jurisdiction.trim().toUpperCase() : '') ||
        'ALL'
      // A value outside the closed set is REFUSED, not forwarded: the media
      // server answers an unknown scope with an empty page, which this tool
      // would otherwise report as "not in the recorded archive" — a fabricated
      // fact about the legislature produced by a typo.
      if (!MEDIA_JURISDICTIONS.includes(jurisdiction as (typeof MEDIA_JURISDICTIONS)[number])) {
        return {
          available: false,
          hearing_ref: ref,
          reason:
            `'${jurisdiction}' is not a jurisdiction this server scans. Pass ` +
            `'AR', 'MS', or 'ALL' (the default, which spans both). Nothing was ` +
            'looked up, so draw no conclusion about whether the hearing exists.',
        }
      }
      const hearings = await listAllMediaHearings(jurisdiction, signal)
      // Rows are read as RECORDS before they are matched, not after. The client's
      // types promise objects, but a 200 with a short body is a real substrate
      // quirk, and matching on the raw row first would dereference a null and
      // convert a successful read into a metered failure — the tolerant read
      // below would then never be reached. A non-object row cannot carry any of
      // the four keys, so dropping it here loses nothing.
      const rows = hearings
        .map((h) => asRecord(h))
        .filter((h): h is Record<string, unknown> => h !== null)
      // The canonical 4-key match order, mirroring `resolveHearingTranscript`
      // exactly. All four are DETERMINISTIC shared keys — never a title/date
      // guess — so a match cannot attach the wrong recording to a meeting.
      const matched = rows.filter(
        (h) =>
          str(h, 'hearing_id') === ref ||
          str(h, 'arkleg_hearing_id') === ref ||
          str(h, 'platform_scheduled_meeting_id') === ref ||
          str(h, 'arkleg_hearing_slug') === ref,
      )
      // The same media row can appear twice when a page boundary overlaps a
      // library that changed mid-sweep. That is ONE hearing, not a collision, so
      // it is de-duplicated by media id before ambiguity is judged — otherwise
      // the refusal below would name the same id twice and tell the caller to
      // re-ask with an id that lands right back here, leaving the record
      // permanently unresolvable.
      const seen = new Set<string>()
      const matches = matched.filter((h) => {
        const id = str(h, 'hearing_id')
        if (!id) return true
        if (seen.has(id)) return false
        seen.add(id)
        return true
      })
      // The product of this tool is a CONFIRMED join, so a ref that lands on more
      // than one row is refused rather than resolved first-wins: the four id
      // spaces are independent, and silently returning whichever row the media
      // server happened to page first would publish an arbitrary join as
      // confirmed. Naming the colliding media ids is what lets the caller
      // disambiguate on the next call.
      if (matches.length > 1) {
        const ids = matches
          .map((h) => str(h, 'hearing_id'))
          .filter((id): id is string => id !== null)
        return {
          available: false,
          hearing_ref: ref,
          // The ids are carried as DATA as well as prose: telling a caller to
          // re-ask with one of them and then making it parse them out of an
          // English sentence is a recovery path only a careful reader finds.
          ...(ids.length ? { candidate_media_hearing_ids: ids } : {}),
          reason:
            `That reference matches ${matches.length} recorded hearings under ` +
            `jurisdiction ${jurisdiction}` +
            (ids.length ? ` (media hearing_ids ${ids.join(', ')})` : '') +
            ', so the join is ambiguous and no single record can be returned. ' +
            (ids.length
              ? 'Re-ask with the media hearing_id of the one you mean.'
              : // Advice that cannot be followed is worse than none: if not one
                // colliding row carries a media id, there is no id to re-ask
                // with, and saying so is the only honest answer.
                'None of the colliding rows carries a media hearing_id, so this ' +
                'reference cannot be disambiguated by id on a later call — treat ' +
                'the join as unresolvable rather than picking one.'),
        }
      }
      if (matches.length === 0) {
        return {
          available: false,
          hearing_ref: ref,
          reason:
            'No recorded hearing in the scanned media library matches that ' +
            `reference under jurisdiction ${jurisdiction}. Most committee ` +
            'meetings are never recorded, so a missing recording is the ' +
            'ordinary case rather than a fault' +
            (jurisdiction === 'ALL'
              ? '. '
              : `, but this scan covered ${jurisdiction} only — a recording ` +
                'filed under another state would not have been seen. ') +
            'The scan is bounded and carries no completeness guarantee, so ' +
            'report it as not found in this scan rather than concluding that ' +
            'the hearing was never recorded or does not exist, and do not ' +
            'infer join keys or an ingest state for it.',
        }
      }
      // Already a record (the rows were normalized before matching), and read
      // through the same tolerant helpers the extractors use: the client's types
      // say these fields are always there, but a blank string is not an
      // identifier — a "join key" that is `''` would read as present and resolve
      // to nothing.
      const matchRec = matches[0]
      const mediaHearingId = str(matchRec, 'hearing_id')
      // The media id is the ONE key this record is addressable and citable by.
      // A row without it (a 200 with a short body) is not a hearing anyone can
      // open, so it is reported as a miss rather than dressed up as a joined
      // record whose provenance would have to say nothing matched.
      if (!mediaHearingId) {
        return {
          available: false,
          hearing_ref: ref,
          reason:
            'A media row matched that reference but carries no hearing_id, so ' +
            'there is no citable record to return. Treat the lookup as ' +
            'unresolved rather than reading join keys off a record that cannot ' +
            'be opened.',
        }
      }
      const meetingId = str(matchRec, 'platform_scheduled_meeting_id')
      const slug = str(matchRec, 'arkleg_hearing_slug')
      const arklegHearingId = str(matchRec, 'arkleg_hearing_id')
      const ingestStatus = str(matchRec, 'ingest_status')

      // The platform half is a SECOND substrate read over the join key, so it
      // fails independently: a platform hiccup must not lose the media half the
      // caller already earned.
      let platformRecord: Record<string, unknown> = {
        available: false,
        reason:
          'The media record carries no platform_scheduled_meeting_id, so this ' +
          'recording has not been joined to a platform scheduled meeting yet and ' +
          'there is no platform record to read.',
      }
      if (meetingId) {
        try {
          const meeting = asRecord(await getHearing(meetingId, signal))
          const platformId = meeting ? str(meeting, 'id') : null
          if (!meeting || !platformId) {
            platformRecord = {
              available: false,
              reason:
                'The platform-api returned no scheduled meeting for join key ' +
                `${meetingId}, so the join key is present but does not resolve.`,
            }
          } else if (platformId !== meetingId) {
            // The whole product of this tool is a CONFIRMED join, so the two
            // ids are reconciled rather than assumed: a record that answers to
            // a different id than the key it was fetched with (a redirect, a
            // merged meeting, a stale join) is reported as a disagreement, not
            // presented as the join holding.
            platformRecord = {
              available: false,
              reason:
                `The media record joins to platform_scheduled_meeting_id ${meetingId}, ` +
                `but the platform-api answered with meeting id ${platformId}. The two ` +
                'sides disagree, so this join is not confirmed — reconcile them before ' +
                'treating either id as canonical.',
            }
          } else {
            const committee = asRecord(meeting.committee)
            const arklegMeetingId = str(meeting, 'arkleg_meeting_id')
            const meetingDate = str(meeting, 'meeting_date')
            const meetingJurisdiction = str(meeting, 'jurisdiction')
            const arklegCommitteeId = committee
              ? str(committee, 'arkleg_committee_id')
              : null
            const meetingSlug = str(meeting, 'arkleg_hearing_slug')
            platformRecord = {
              available: true,
              meeting_id: platformId,
              // Omitted, never nulled: older platform deploys do not serve some
              // of these fields at all, and a null would read as "the substrate
              // says no" rather than "the substrate never said".
              ...(arklegMeetingId ? { arkleg_meeting_id: arklegMeetingId } : {}),
              ...(meetingDate ? { meeting_date: meetingDate } : {}),
              ...(meetingJurisdiction ? { jurisdiction: meetingJurisdiction } : {}),
              ...(arklegCommitteeId ? { arkleg_committee_id: arklegCommitteeId } : {}),
              ...(typeof meeting.has_agenda === 'boolean'
                ? { has_agenda: meeting.has_agenda }
                : {}),
              // A CANCELLED meeting is still a real join, and omitting the flag
              // would answer "what does this recording link to" with a meeting
              // presented as though it stood — the substrate serves the fact, so
              // withholding it is the quiet wrongness the rest of this block
              // exists to prevent. `is_legislative` rides along for the same
              // reason: a room reservation is not a committee hearing.
              ...(typeof meeting.is_cancelled === 'boolean'
                ? { is_cancelled: meeting.is_cancelled }
                : {}),
              ...(typeof meeting.is_legislative === 'boolean'
                ? { is_legislative: meeting.is_legislative }
                : {}),
              ...(meetingSlug ? { arkleg_hearing_slug: meetingSlug } : {}),
            }
          }
        } catch (err) {
          // A cancelled call is not a platform failure. Swallowing it here would
          // hand back a metered success whose reason invents a substrate fault
          // that never happened, so the abort is rethrown and settled as one.
          if (isAbort(err, signal)) throw err
          platformRecord = {
            available: false,
            reason:
              'The platform scheduled-meeting read failed for join key ' +
              `${meetingId}, so the platform side of this join could not be ` +
              'confirmed on this call.',
          }
        }
      }

      // `ingest_status` is what makes a coverage block MEAN anything — without it
      // every flag below is unanchored, and a zeroed block presented as complete
      // is the fabrication this contract exists to prevent. A status we do not
      // recognize is the same problem wearing a value: `transcriptReady` answers
      // false for anything outside the known set, which would publish a
      // confident readiness claim about a lifecycle we cannot interpret.
      const knownStatus =
        ingestStatus !== null &&
        INGEST_STATUSES.includes(ingestStatus as IngestStatus)
      const segmentCount = int(matchRec, 'segment_count')
      const durationMs = int(matchRec, 'duration_ms')
      const contentDurationMs = int(matchRec, 'content_duration_ms')
      // Absent ≠ false here too, exactly like `has_summary`/`has_moments`: a
      // media deploy that does not serve `has_transcript` would otherwise have
      // its silence published as a confident "no transcript", which also steers
      // the citation ladder away from a transcript that may well exist.
      const hasTranscript =
        typeof matchRec.has_transcript === 'boolean' ? matchRec.has_transcript : null
      const transcriptUnknown = {
        available: false,
        reason:
          'The media record does not report has_transcript, so whether a ' +
          'transcript exists for this recording is unknown — do not read the ' +
          'absence as "not transcribed".',
      }
      const ingestCoverage: Record<string, unknown> = !ingestStatus
        ? {
            available: false,
            reason:
              'The media record carries no ingest_status, so how far this ' +
              'recording got through ingest is unknown — do not read the absence ' +
              'as "not started".',
          }
        : !knownStatus
          ? {
              available: false,
              reason:
                `The media record reports ingest_status '${ingestStatus}', which ` +
                'this server does not recognize, so what it means for transcript ' +
                'readiness cannot be stated. Treat the ingest state as unknown ' +
                'rather than as "not ready".',
            }
          : {
              available: true,
              ingest_status: ingestStatus,
              // BOTH halves, the same rule `list_recent_hearings` documents: a
              // row can carry a transcript that is still pending or failed, and
              // a ready status with no transcript row is equally unopenable. The
              // provenance ladder below reads THIS field, so the result and the
              // citation cannot disagree about what exists.
              transcript_ready:
                hasTranscript === null
                  ? transcriptUnknown
                  : hasTranscript &&
                    transcriptReady(
                      ingestStatus as IngestStatus,
                      matchRec.transcript_provisional === true,
                    ),
              has_transcript: hasTranscript ?? transcriptUnknown,
              ...(typeof matchRec.transcript_provisional === 'boolean'
                ? { transcript_provisional: matchRec.transcript_provisional }
                : {}),
              // Counts and durations get the same absent-≠-zero treatment as the
              // optional flags: a `null` segment_count inside an `available:
              // true` block would read as "we counted, and it was nothing".
              segment_count: segmentCount ?? {
                available: false,
                reason:
                  'The media record carries no segment_count, so how much of this ' +
                  'recording has been transcribed is unknown — not zero.',
              },
              duration_ms: durationMs ?? {
                available: false,
                reason:
                  'The media record carries no duration_ms, so the length of this ' +
                  'recording is unknown — not zero.',
              },
              ...(typeof matchRec.has_summary === 'boolean'
                ? { has_summary: matchRec.has_summary }
                : {}),
              ...(typeof matchRec.has_moments === 'boolean'
                ? { has_moments: matchRec.has_moments }
                : {}),
              // Through `int()` like its sibling `duration_ms`, not a bare
              // `typeof … === 'number'`: a NaN passes the loose check and
              // serializes as a bare `null` inside this available block, which
              // is the exact output every other field here is guarded against.
              ...(contentDurationMs !== null
                ? { content_duration_ms: contentDurationMs }
                : {}),
            }

      return {
        available: true,
        hearing_ref: ref,
        // Same rule as the coverage numbers: a null title or date inside an
        // `available: true` record is an assertion the substrate never made.
        title: str(matchRec, 'title') ?? {
          available: false,
          reason: 'The media record carries no title for this recording.',
        },
        date: str(matchRec, 'date') ?? {
          available: false,
          reason: 'The media record carries no date for this recording.',
        },
        // Each key is either the value the substrate supplied or a block saying
        // which key it did not, so a caller can tell "not joined yet" apart from
        // "we didn't look".
        join_keys: {
          media_hearing_id: mediaHearingId,
          arkleg_hearing_id: arklegHearingId ?? {
            available: false,
            reason:
              'The media record carries no arkleg_hearing_id, so it cannot be ' +
              'addressed by its raw ArkLeg identifier.',
          },
          arkleg_hearing_slug: slug ?? {
            available: false,
            reason:
              'The ingest never slugged this recording, so the deterministic ' +
              'YYYY-MM-DD-<committee-slug> key shared with the platform meeting ' +
              'is not available for it.',
          },
          platform_scheduled_meeting_id: meetingId ?? {
            available: false,
            reason:
              'The substrate has not resolved this recording to a platform ' +
              'scheduled meeting, so the platform join key is not set.',
          },
        },
        ingest_coverage: ingestCoverage,
        platform_record: platformRecord,
      }
    },
    // The AD-21 ladder, honest at every rung: a transcribed recording cites the
    // transcript record it actually has; an untranscribed one falls back to the
    // platform meeting it joins to (the transcript path would 404); and a
    // recording with neither says so rather than pointing anywhere.
    provenance: (data) => {
      const rec = asRecord(data)
      if (!rec) return []
      const keys = asRecord(rec.join_keys)
      const hearingId = keys ? str(keys, 'media_hearing_id') : null
      if (!hearingId) {
        const ref = str(rec, 'hearing_ref')
        // The ref is echoed off the RESULT, not read from the call arguments —
        // it names the lookup that found nothing, and carries a null locator, so
        // it claims no record the substrate did not return. The result's OWN
        // reason is reused when it has one, because the miss has several causes
        // (unknown ref, refused jurisdiction, a row with no id) and only the
        // result knows which one happened.
        return [
          ref
            ? unavailable(
                ref,
                'hearing',
                str(rec, 'reason') ??
                  'No recorded hearing matches this reference, so there is no ' +
                    'substrate record to open for it.',
              )
            : unidentified('get_hearing_ingestion_shape', 0, 'hearing', 'hearing_ref'),
        ]
      }
      const coverage = asRecord(rec.ingest_coverage)
      // The platform rung is only citable when the platform half CONFIRMED it on
      // this call. A join key whose read 404'd, failed, or answered with a
      // different id is a path this very result says it could not open — citing
      // it would be the same defect as citing a transcript that does not exist,
      // one rung down the ladder.
      const platformConfirmed =
        asRecord(rec.platform_record)?.available === true
      const meetingId =
        platformConfirmed && keys ? str(keys, 'platform_scheduled_meeting_id') : null
      // `transcript_ready` is the result's own both-halves verdict (a ready
      // status AND a transcript row), so citing off it is what keeps the
      // citation from claiming a path the result says does not exist. An
      // unavailable coverage block leaves it undefined, which falls through to
      // the platform meeting exactly like a not-ready recording.
      const locator =
        coverage?.transcript_ready === true
          ? P.mediaTranscript(hearingId)
          : meetingId
            ? P.hearing(meetingId)
            : null
      return [
        locator
          ? cited(hearingId, 'hearing', locator)
          : unavailable(
              hearingId,
              'hearing',
              'This recording has no transcript yet, and no platform ' +
                'scheduled meeting was confirmed for it on this call, so there ' +
                'is no substrate record path to cite. See platform_record for ' +
                'why the join could not be read.',
            ),
      ]
    },
  },

  /* ── Money / campaign finance (Arkansas Watch disclosure API) ───────────────
   * All six declare the `money` paid scope (AD-7) and nothing else. None of them
   * checks a tier: the gate, the limiter and the meter all run in the pipeline
   * ahead of `def.run` (AD-8), so a tier test in here would be a second, quieter
   * copy of a decision that is already made.
   *
   * Arkansas only, and contributions only. Expenditures, lobbying and
   * sitting-legislator tagging are deliberately absent — the last one needs a
   * SECOND substrate read (the platform roster) to be anything more than a name
   * guess, and a wrong "this donor funds a sitting member" claim is exactly the
   * kind of fabrication the money surface cannot afford.
   */
  {
    name: 'search_money_filers',
    scope: 'money',
    title: 'Search campaign-finance filers',
    description:
      'Find an Arkansas campaign-finance filer — a candidate committee or a PAC — by ' +
      'name, or list the biggest committees by total raised when you pass no `query`. ' +
      'Returns each filer with its filer_id (pass it to the other money tools), type, ' +
      'recorded names, total raised and spent, contribution counts, and the year range ' +
      'the disclosures cover. `result.mode` says which question was answered: "search" ' +
      'for a name lookup, "top" for the biggest-committees listing. When ' +
      '`result.available` is false the disclosure API returned no filer list at all and ' +
      '`filers`/`filer_count` are null — that is "we could not see the list", not "no ' +
      'filer matched". `filers_unusable_excluded` counts rows the payload carried ' +
      'that could not be read at all; read `coverage` before calling a page the ' +
      'complete set of matches. A committee is the ' +
      'filer_id AS RETURNED — never regroup filers by name to merge what look like the ' +
      'same committee, because a committee is reissued an id every time it ' +
      're-registers and the dataset owners treat those as distinct filers. Requires the ' +
      'paid `money` scope: a free credential gets scope_not_in_tier, which is a billing ' +
      'answer and not worth retrying.',
    inputSchema: {
      // `.trim()` BEFORE `.min(2)`, and the order is load-bearing. `min(2)` alone
      // accepts '  ': the whitespace clears the bound, then the trim in `run` empties
      // it, and the tool silently answers a DIFFERENT question (the top-committees
      // listing) than the one that was asked. Zod applies string checks in
      // declaration order, so the bound here is measured against the trimmed value.
      // Bounded at 2 for the same reason `search_transcripts` bounds `q`: a
      // one-character name search matches most of the dataset, and refusing it at the
      // schema costs the caller nothing and spends no metered upstream call.
      query: z
        .string()
        .trim()
        .min(2)
        .optional()
        .describe('Filer name substring (>= 2 chars). Omit to list the top committees.'),
      limit: intRange(1, 100, 'Max filers for the top-committees listing (default 10)'),
    },
    run: async (a, signal) => {
      const query = (a.query as string | undefined)?.trim()
      const limit = (a.limit as number | undefined) ?? 10
      // Two different endpoints behind one question, exactly as the client exposes
      // them. `limit` governs only the top listing: `searchFilers` pins its own
      // page size at 50 server-side, so echoing the caller's limit onto a search
      // would describe a window that was never applied.
      const filers = query
        ? await searchFilers(query, signal)
        : await topFilers(limit, signal)
      const mode = query ? 'search' : 'top'
      // Verbatim substrate rows. Nothing is renamed or merged here: the raw
      // `entity_name_raw` / `committee_name` / `first_name` / `last_name` fields
      // are what the SoS recorded, and composing one display name out of them
      // would be this tool inventing an identity the filing never stated.
      const rows = moneyRows(filers)
      if (rows === null) {
        return {
          available: false,
          mode,
          query: query ?? null,
          limit: query ? null : limit,
          reason:
            'The disclosure API did not return a filer list for this request, so ' +
            'there is nothing to report. This is NOT a statement that no filer ' +
            'matched — an empty match comes back as available:true with zero rows.',
          filer_count: null,
          filers: null,
          filers_unusable_excluded: null,
          coverage: null,
        }
      }
      const filerRows = moneyRecords(rows)
      // The page-full test runs on the RAW row count, not the readable one: a
      // genuinely full page containing one unreadable row would otherwise compute
      // 49 >= 50 and drop the "there are probably more matches" warning — the
      // truncation disclosure disappearing precisely because the payload was worse.
      const unusable = rows.length - filerRows.length
      return {
        available: true,
        mode,
        query: query ?? null,
        limit: query ? null : limit,
        reason: null,
        filer_count: filerRows.length,
        filers: filerRows,
        // Counted, not silently dropped — the same rule the receipts and donor
        // ledgers follow. A committee vanishing from a name search is an
        // undisclosed gap in exactly the list the caller asked for.
        filers_unusable_excluded: unusable,
        // The search path's page size is the CLIENT's, not the caller's, and it is
        // reported rather than left for a caller to infer from a round number: a
        // full page is a truncated result set that otherwise reads as "these are
        // all the committees matching that name".
        coverage:
          (mode === 'search'
            ? `Name search returns at most ${MONEY_FILER_SEARCH_PAGE} filers (the ` +
              'disclosure endpoint’s own page size — the `limit` argument does not ' +
              `apply to a search); ${rows.length} returned` +
              (rows.length >= MONEY_FILER_SEARCH_PAGE
                ? ', so this is a FULL page and there are probably more matches. Narrow the query.'
                : '.')
            : `Top committees by recorded contributions, ${rows.length} of the ` +
              `requested ${limit}.`) +
          (unusable > 0
            ? ` ${unusable} row(s) could not be read at all and were dropped ` +
              '(`filers_unusable_excluded`).'
            : ''),
      }
    },
    provenance: (data) => moneyFilerEntries('search_money_filers', data, 'filers'),
  },
  {
    name: 'get_money_filer',
    scope: 'money',
    title: 'Get a campaign-finance filer',
    description:
      'The money profile of one Arkansas filer: its record and totals, the funding ' +
      'summary (itemized vs non-itemized, organization vs individual), its largest ' +
      'donors, and money raised per calendar year. Pass a filer_id from ' +
      'search_money_filers. A donor `name` of null means the disclosure did not record ' +
      'a readable giver — say so plainly rather than describing it as an unknown or ' +
      'anonymous donor, which are different claims. A donor `count` of null means the ' +
      'payload did not say how many contributions that giver made; it is not one. ' +
      '`donor_count` is how many readable donor rows the response carried, ' +
      '`donors_returned` how many survived the `donor_limit` truncation. Any block ' +
      'the payload did not ' +
      'carry comes back NULL rather than empty or zeroed (`donors`, `donor_count`, ' +
      '`by_year`, `funding_summary`): null means "this response did not include it", ' +
      'while an empty list or a zero is a real answer meaning "there is none". Never ' +
      'read one as the other. This tool carries no `available` flag: absence is ' +
      'reported per BLOCK here, because a filer profile has no single block whose ' +
      'loss makes the whole answer unavailable. Read `coverage` before presenting ' +
      'the funding summary or yearly totals as the filer’s certified books. Use ' +
      'list_money_filer_contributions for the individual receipts and ' +
      'get_money_filer_reconciliation for the recovered-paper split. Requires the paid ' +
      '`money` scope.',
    inputSchema: {
      // The bound is OURS, not the endpoint's: a filer id below 1 cannot exist, so
      // refusing it here spends no metered upstream call. Same rule as the doc ids
      // on get_bill_version_diff.
      filer_id: z
        .number()
        .int()
        .min(1)
        .max(2147483647)
        .describe('Filer id from search_money_filers'),
      donor_limit: intRange(1, 200, 'Max donors to return (default 25)'),
    },
    run: async (a, signal) => {
      // `MaybePartial` because a 200 can omit a block (see the type). What is NOT
      // done anywhere below is substituting a zero or an empty list for a missing
      // block — an absent block stays absent, and says so.
      const detail = (await getFiler(
        a.filer_id as number,
        MONEY_AGGREGATE_TXN_LIMIT,
        signal,
      )) as MaybePartial<WatchFilerDetail>
      const donorLimit = (a.donor_limit as number | undefined) ?? 25
      const donorRows = moneyRows(detail?.donors)
      const ledgerDonors = donorRows === null ? null : toLedgerDonors(moneyRecords(donorRows))
      const donors =
        ledgerDonors === null
          ? null
          : filterDonors(ledgerDonors.donors, { limit: donorLimit })
      const seriesRows = moneyRows(detail?.timeseries)
      const series = seriesRows === null ? null : toTimeseries(moneyRecords(seriesRows))
      return {
        filer: asRecord(detail?.filer),
        funding_summary: asRecord(detail?.fundingSummary),
        // The READABLE donor rows in the payload, NOT the returned page: naming a
        // post-truncation length `donor_count` published "this filer has 25 donors"
        // every time the payload carried more, which is a fact about our default
        // limit dressed as a fact about the filer.
        donor_count: ledgerDonors === null ? null : ledgerDonors.donors.length,
        donors_returned: donors === null ? null : donors.length,
        donors_unusable_excluded: ledgerDonors === null ? null : ledgerDonors.unusable,
        donors: donors === null ? null : (donors as Array<MoneyDonor>).map(moneyDonorOut),
        by_year: series === null ? null : rollupByYear(series.points),
        by_year_unusable_excluded: series === null ? null : series.unusable,
        coverage:
          `Aggregates come from a read at the ${MONEY_AGGREGATE_TXN_LIMIT}-transaction ` +
          'window; whether the disclosure API computes them over the whole ledger or ' +
          'only that window is not stated by the API, so do not present them as ' +
          'certified filer-level totals. ' +
          // Only CLAIM a truncation that happened: "truncated to 25 of 3 readable"
          // asserts a cut nobody made, and on an absent block asserts one on rows
          // that were never there.
          (ledgerDonors === null
            ? 'The donor block was absent from this response, so there is no donor ' +
              'list to report at all. '
            : `Donors are the largest givers by total: ${ledgerDonors.donors.length} ` +
              'readable row(s) in the payload, ' +
              (ledgerDonors.donors.length > donorLimit
                ? `truncated to the top ${donorLimit} — not the complete donor list. `
                : 'all returned (the `donor_limit` did not cut anything, but the ' +
                  'payload itself is not certified to be the complete donor list). ')) +
          'Yearly totals are rolled up from the ' +
          'monthly contribution series. Rows that could not be read at all are ' +
          'dropped and counted in the `*_unusable_excluded` fields. A null block ' +
          '(rather than an empty one) means this response did not carry it at all.',
      }
    },
    provenance: (data) => moneyFilerSubject('get_money_filer', data),
  },
  {
    name: 'list_money_filer_contributions',
    scope: 'money',
    title: 'List a filer’s contributions',
    description:
      'The individual contribution receipts disclosed for one filer — donor name, date, ' +
      'amount, the SoS report each row was filed on, and `recovered`: true when the row ' +
      'was recovered by OCR from a scanned PAPER filing the SoS system never machine-' +
      'read (see get_money_filer_reconciliation for the totals that implies). ' +
      '`recovered` is NULL when the ledger carried no source column for that row: ' +
      'unknown provenance, not "the state digitized it" — the raw `source` value is ' +
      'echoed on each row so you can see what was actually recorded. Filter ' +
      'with `query` (donor substring), `year`, `min_amount` and `recovered_only`, and ' +
      'sort by amount, recency or donor name. A donor of null means the filing recorded ' +
      'no readable giver — do not call it anonymous. COVERAGE: the disclosure endpoint ' +
      'returns a bounded page of transactions, so this is a window on the ledger and ' +
      'not the whole of it — `result.coverage` says how wide, and how many rows were ' +
      'returned. `contribution_count` is simply how many rows are in ' +
      '`contributions` after truncation — never a filer-level count. ' +
      '`matched_count`/`matched_total` describe EVERY row the filters kept ' +
      'inside that window, including rows past `limit` that are not in ' +
      '`contributions`. Two rows can be excluded silently otherwise, so both are ' +
      'reported: `undated_excluded` counts rows a `year` filter dropped for having no ' +
      'usable date, and `unusable_excluded` counts rows with no readable amount or id. ' +
      'When `result.available` is false the payload carried no transactions block at ' +
      'all and every count, total and the row list are null — that is not a filer with ' +
      'no contributions. Never present the ' +
      'filtered total as the filer’s total raised; that number is on get_money_filer. ' +
      'Requires the paid `money` scope.',
    inputSchema: {
      filer_id: z
        .number()
        .int()
        .min(1)
        .max(2147483647)
        .describe('Filer id from search_money_filers'),
      // Trimmed before the bound — see search_money_filers. Here a blank query would
      // not switch questions, it would just be a filter that silently did nothing.
      query: z
        .string()
        .trim()
        .min(2)
        .optional()
        .describe('Donor name substring (>= 2 chars)'),
      year: z
        .number()
        .int()
        .min(1900)
        .max(2200)
        .optional()
        .describe('Keep only receipts dated in this calendar year'),
      min_amount: z
        .number()
        .min(0)
        .optional()
        .describe('Keep only receipts of at least this many dollars'),
      recovered_only: z
        .boolean()
        .optional()
        .describe('Keep only rows recovered from paper filings (source = ocr_paper)'),
      sort: z
        .enum(['amount', 'recent', 'name'])
        .optional()
        .describe("Sort order (default 'recent')"),
      limit: intRange(1, 200, 'Max receipts (default 100)'),
    },
    run: async (a, signal) => {
      const detail = (await getFiler(
        a.filer_id as number,
        MONEY_RECEIPT_TXN_LIMIT,
        signal,
      )) as MaybePartial<WatchFilerDetail>
      const filer = asRecord(detail?.filer)
      const txnRows = moneyRows(detail?.transactions)
      const rowLimit = (a.limit as number | undefined) ?? 100
      if (txnRows === null) {
        // Every count and the row list pinned NULL, the same shape
        // get_money_filer_reconciliation uses when its block is absent. A `0` and an
        // `[]` here would both read as "this filer disclosed no contributions",
        // which is a factual claim nobody made.
        return {
          available: false,
          filer,
          reason:
            'The disclosure payload for this filer carried no transactions block, so ' +
            'no receipts could be read. This is NOT a statement that the filer ' +
            'disclosed no contributions.',
          contribution_count: null,
          matched_count: null,
          matched_total: null,
          undated_excluded: null,
          unusable_excluded: null,
          contributions: null,
          coverage:
            `Read at the ${MONEY_RECEIPT_TXN_LIMIT}-transaction window, but the ` +
            'response carried no transactions block to filter.',
        }
      }
      const { receipts, unusable } = toLedgerReceipts(txnRows)
      const year = a.year as number | undefined
      const filters = {
        query: a.query as string | undefined,
        minAmount: a.min_amount as number | undefined,
        recoveredOnly: a.recovered_only as boolean | undefined,
        sort: a.sort as LedgerSort | undefined,
        // `filterReceipts` slices to its `limit` BEFORE anything else can sum the
        // result, so passing the caller's limit here would make `matched_total` a
        // top-N sum published as the filtered total — with `sort:'amount'` and more
        // matches than `limit`, materially understated. The full filtered set is
        // what gets aggregated; the row limit is applied after, below.
        limit: receipts.length,
      }
      // `as` because `filterReceipts` is typed on the shared `LedgerReceipt` and so
      // erases the raw `source` column these rows carry (it passes it through at
      // runtime — the filter never rebuilds a row).
      const matched = filterReceipts(receipts, { ...filters, year }) as Array<MoneyReceipt>
      // A `year` filter matches on the date's `YYYY` prefix, so a row with no usable
      // date drops out of the answer entirely. Counted against the set that passed
      // every OTHER filter, so the number means "kept but for the date".
      const undatedExcluded =
        year === undefined
          ? null
          : filterReceipts(receipts, filters).filter(
              (r) => !/^\d{4}/.test(r.date ?? ''),
            ).length
      const rows = matched.slice(0, rowLimit)
      return {
        available: true,
        filer,
        reason: null,
        contribution_count: rows.length,
        // Over the FULL filtered set, never the returned page: named `matched_*` and
        // never `total`, because it is the sum of what the filters kept within the
        // fetched window, and a caller that read it as "total raised" would be off
        // by everything the window and the filters excluded.
        matched_count: matched.length,
        matched_total: matched.reduce((sum, r) => sum + r.amount, 0),
        undated_excluded: undatedExcluded,
        unusable_excluded: unusable,
        contributions: rows.map(moneyReceiptOut),
        coverage:
          `Read from the most recent ${MONEY_RECEIPT_TXN_LIMIT} disclosed ` +
          `transactions for this filer, then filtered, sorted and truncated to ` +
          `${rowLimit} row(s) — ${matched.length} row(s) matched. A filer with more ` +
          'than the fetch window has receipts this call did not see, so treat these ' +
          'counts and sums as describing that window only — the filer-level totals ' +
          'are on get_money_filer.',
      }
    },
    // ONE entry: the filer record these receipts were disclosed in. There is no
    // addressable transaction endpoint in the client, so a per-row citation would
    // name a path nothing calls — which is the same failure as inventing a URL. The
    // transaction window is in `coverage`, not the locator (see `P.watchFiler`).
    provenance: (data) => moneyFilerSubject('list_money_filer_contributions', data),
  },
  {
    name: 'get_money_filer_reconciliation',
    scope: 'money',
    title: 'Reconcile a filer’s recovered paper filings',
    description:
      'The provenance split for one filer’s contributions: the SoS DIGITIZED baseline ' +
      '(source "api") versus the money RECOVERED by OCR from scanned paper filings the ' +
      'SoS system never machine-read (source "ocr_paper"), as dollar totals and row ' +
      'counts, plus the breakdown by funding-source type. This is the "SoS baseline $X, ' +
      '+$Y recovered" answer, and it is the strongest thing this dataset can say that ' +
      'no other campaign-finance source can. A filer with nothing recovered answers ' +
      'available:true with zeros — that is a real finding, not a gap. ' +
      '`split_total` is exactly baseline + recovered, i.e. the sum of THIS provenance ' +
      'split within the transaction window read — it is not the filer’s books, and it ' +
      'can differ from the `total_contributions` on the embedded `filer` record, which ' +
      'the dataset computes separately over all filings. If they disagree, report both ' +
      'rather than picking one. When ' +
      '`result.available` is false the disclosure payload carried no provenance block ' +
      'at all and every SPLIT total is null: relay that plainly and never read it as ' +
      'zeros. The embedded `filer` record still carries its own recorded totals on that ' +
      'branch — those are the filer’s numbers, not a provenance split, so do not ' +
      'present them as a baseline or as recovered money. ' +
      'Requires the paid `money` scope.',
    inputSchema: {
      filer_id: z
        .number()
        .int()
        .min(1)
        .max(2147483647)
        .describe('Filer id from search_money_filers'),
    },
    run: async (a, signal) => {
      // No try/catch. A 404 for an unknown filer stays a metered tool failure,
      // exactly like get_bill: turning a thrown upstream error into
      // `available: false` would tell the caller "this filer has no provenance
      // block" when the truth is "we never reached the disclosure API".
      const detail = (await getFiler(
        a.filer_id as number,
        MONEY_AGGREGATE_TXN_LIMIT,
        signal,
      )) as MaybePartial<WatchFilerDetail>
      const filer = asRecord(detail?.filer)
      const breakdown = moneySourceBreakdown(detail?.sourceBreakdown)
      const sourceTypes = moneyRows(detail?.sourceTypeBreakdown)
      if (!breakdown) {
        // Unavailability is a successful RESULT with every aggregate pinned null,
        // never a zeroed one. A zero here would read as "the SoS digitized all of
        // it" / "nothing was recovered", and nobody made either claim.
        return {
          available: false,
          filer,
          reason:
            'The disclosure payload for this filer carried no source breakdown, so ' +
            'the digitized baseline cannot be separated from the recovered paper ' +
            'filings. This is NOT a statement that nothing was recovered. The ' +
            'embedded filer record may still carry its own recorded totals; those ' +
            'are the filer’s figures, not a provenance split, and none of the split ' +
            'fields below can be inferred from them.',
          baseline_total: null,
          baseline_count: null,
          recovered_total: null,
          recovered_count: null,
          split_total: null,
          source_types: null,
          coverage: MONEY_RECONCILIATION_COVERAGE,
        }
      }
      return {
        available: true,
        filer,
        reason: null,
        baseline_total: breakdown.api,
        baseline_count: breakdown.api_n,
        recovered_total: breakdown.ocr_paper,
        recovered_count: breakdown.ocr_paper_n,
        // Named for its DERIVATION, not for authority: it is the sum of the two
        // halves of this split and nothing else. The filer row alongside it carries
        // `total_contributions` from a different computation, and the two are allowed
        // to disagree — calling this one `total` invited a caller to treat it as the
        // filer's books and then read the mismatch as a bug in one of them.
        split_total: breakdown.api + breakdown.ocr_paper,
        // Null, not `[]`, when the payload omits the block: an empty array reads as
        // "there are no funding-source types", which is a different fact from "this
        // response did not carry them".
        source_types:
          sourceTypes === null
            ? null
            : moneyRecords(sourceTypes).map((s) => ({
                source_type: moneyStr(s.source_type),
                total: moneyNum(s.total),
                contribution_count: moneyNum(s.n_contributions),
                donor_count: moneyNum(s.n_donors),
              })),
        coverage: MONEY_RECONCILIATION_COVERAGE,
      }
    },
    // Cited on BOTH branches: the filer record was really read either way, and the
    // unavailable branch is a fact about the payload's provenance block rather than
    // about the record's existence.
    provenance: (data) => moneyFilerSubject('get_money_filer_reconciliation', data),
  },
  {
    name: 'search_money_donors',
    scope: 'money',
    title: 'Search campaign-finance donors',
    description:
      'Find a donor identity — an individual or an organization — across Arkansas ' +
      'campaign-finance filings. The dataset GROUPS the different SoS spellings of one ' +
      'giver into a single identity, so a search returns group_id values (pass one to ' +
      'get_money_donor) with the number of spellings behind each, the kind (person or ' +
      'organization) and the recorded totals given and spent as returned. `n_parties` ' +
      'is how many recorded ' +
      'name variants were grouped, not how many people — a high count is a messy ' +
      'ledger, not a network. A `group_name` of null means the grouped spellings were ' +
      'all unreadable ledger artifacts, not a donor called "unknown". When ' +
      '`result.available` is false the API returned no donor list at all and ' +
      '`donors`/`donor_count` are null, which is not the same as no match. ' +
      '`donors_unusable_excluded` counts rows the payload carried that could not be ' +
      'read at all; read `coverage` before calling a page the complete set of ' +
      'matches. Requires the paid `money` scope.',
    inputSchema: {
      // Trimmed before the bound: `'  '` cleared `min(2)` and then went out as an
      // unbounded `?search=` on the upstream call — a whole-dataset scan dressed as
      // a two-character search. See search_money_filers.
      query: z.string().trim().min(2).describe('Donor name substring (>= 2 chars)'),
      limit: intRange(1, 100, 'Max donor identities (default 25)'),
    },
    run: async (a, signal) => {
      const query = (a.query as string).trim()
      const donors = await searchEntityGroups(
        query,
        (a.limit as number | undefined) ?? 25,
        signal,
      )
      const rows = moneyRows(donors)
      if (rows === null) {
        return {
          available: false,
          query,
          reason:
            'The disclosure API did not return a donor list for this search, so ' +
            'there is nothing to report. This is NOT a statement that no donor ' +
            'matched.',
          donor_count: null,
          donors: null,
          donors_unusable_excluded: null,
          coverage: null,
        }
      }
      const groups = moneyRecords(rows).map(moneyGroupOut)
      const limit = (a.limit as number | undefined) ?? 25
      // Raw count for the page-full test, readable count for the answer — see
      // search_money_filers for why the two must not be the same number.
      const unusable = rows.length - groups.length
      return {
        available: true,
        query,
        reason: null,
        donor_count: groups.length,
        donors: groups,
        donors_unusable_excluded: unusable,
        coverage:
          `${rows.length} of at most ${limit} donor identities` +
          (rows.length >= limit
            ? ' — a FULL page, so there are probably more matches. Raise `limit` or narrow the query.'
            : '.') +
          (unusable > 0
            ? ` ${unusable} row(s) could not be read at all and were dropped ` +
              '(`donors_unusable_excluded`).'
            : ''),
      }
    },
    provenance: (data) => moneyDonorEntries('search_money_donors', data, 'donors'),
  },
  {
    name: 'get_money_donor',
    scope: 'money',
    title: 'Get a campaign-finance donor',
    description:
      'One donor identity and everyone it funds: the grouped totals, the recorded name ' +
      'variants behind the group (with state and zip as filed), and the recipient ' +
      'committees ranked by how much they received. Pass a group_id from ' +
      'search_money_donors. The recipients are filer_id values — hand one to ' +
      'get_money_filer or list_money_filer_contributions to see the receipts from the ' +
      'other side. A recipient or variant name of null means the filing recorded no ' +
      'readable one, and a recipient `filerId` of null means the row carried no id ' +
      'this dataset could address — that recipient cannot be looked up. ' +
      'A null `variants`, `recipients` or `recipient_count` means the ' +
      'response did not carry that block at all — distinct from an empty list, which ' +
      'means there genuinely are none. ' +
      'These are FILERS, not offices: nothing here says whether a recipient is a ' +
      'sitting legislator, so do not assert that. This tool carries no `available` ' +
      'flag: absence is reported per BLOCK (a null `group`, `variants` or ' +
      '`recipients`), because no single block’s loss makes the whole answer ' +
      'unavailable. `variants` and `recipients` are returned in full as the API ' +
      'ranked them, with no limit argument. Requires the paid `money` scope.',
    inputSchema: {
      // Trimmed before the bound, so `' '` cannot become a path segment: the group id
      // is free-form upstream, and `min(1)` alone would let whitespace through to a
      // citation and an upstream lookup that can only 404.
      group_id: z
        .string()
        .trim()
        .min(1)
        // `encodeURIComponent` escapes a slash but leaves `.` and `..` intact, and a
        // dot segment is the one input that changes which PATH the request means:
        // `/api/entity-groups/..` normalizes to `/api/entity-groups`, i.e. a
        // different endpoint answering under a locator that names a record.
        .refine((s) => s !== '.' && s !== '..', 'group_id cannot be a path dot-segment')
        .describe('Donor group_id from search_money_donors'),
    },
    run: async (a, signal) => {
      const detail = (await getEntityGroup(
        (a.group_id as string).trim(),
        signal,
      )) as MaybePartial<WatchEntityGroupDetail>
      const group = asRecord(detail?.group)
      const variants = moneyRows(detail?.variants)
      const recipientRows = moneyRows(detail?.recipients)
      const recipients =
        recipientRows === null ? null : moneyRecords(recipientRows).map(moneyRecipientOut)
      return {
        group: group === null ? null : moneyGroupOut(group),
        variants: variants === null ? null : moneyRecords(variants).map(moneyVariantOut),
        // Null, never 0: "this response did not carry the recipient list" and "this
        // donor funded nobody" are different findings about a donor.
        recipient_count: recipients === null ? null : recipients.length,
        recipients,
      }
    },
    provenance: (data) => moneyDonorSubject('get_money_donor', data),
  },

  /* ── StateGov Count, StateGov Clips (clip-tools.ts), The Square (firm-tools.ts) */
  ...FIRM_TOOL_DEFS,

  /* ── A member's own lists, follows and meetings (server 3.3.0, member-tools.ts) */
  ...MEMBER_TOOL_DEFS,

  /* ── One-call snapshot for chat and desktop polling (server 3.5.0, pulse-tool.ts) */
  PULSE_TOOL_DEF,

  /* ── Watched agenda, watched amendments, statutory context (server 3.6.0, workflow-tools.ts) */
  ...WORKFLOW_TOOL_DEFS,

  /* ── A person's own alert settings (server 3.7.0, alert-tools.ts) */
  ...ALERT_TOOL_DEFS,
]

/**
 * The SECOND gate on scope declaration, behind the type system.
 *
 * Types are the primary gate, but `pnpm build` bundles with esbuild, which
 * does not typecheck — so a bad bundle has to refuse to serve rather than ship
 * an ungated tool. Following the boot idiom in `stateleg-mcp.ts`, this runs at
 * MODULE LOAD (below), and the entrypoint imports the registry before it
 * listens, so a violation kills the process before the port is bound.
 *
 * Duplicate names are an error for the same reason: two defs sharing a name
 * would make the scope lookup ambiguous, and the gate would be reading one
 * tool's permission while another tool runs.
 */
export function assertToolScopes(defs: ReadonlyArray<ToolDef> = TOOL_DEFS): void {
  if (defs.length === 0) {
    throw new Error(
      '[stateleg-tools] the tool registry is empty — it failed to build. ' +
        'Serving zero tools silently is worse than refusing to start.',
    )
  }
  const seen = new Set<string>()
  for (const def of defs) {
    // The name is the KEY the scope lookup and `mcp_usage` rows are filed
    // under, so it is constrained to the shape MCP tool names actually take.
    // A trim-only check would pass `' search_bills '` and `'Search_Bills'`,
    // which are distinct keys here but collide in a case-insensitive usage
    // rollup — i.e. billed against the wrong tool.
    if (typeof def.name !== 'string' || !/^[a-z0-9_]+$/.test(def.name)) {
      throw new Error(
        `[stateleg-tools] tool name must be a non-blank string of ` +
          `[a-z0-9_], got ${JSON.stringify(def.name)} — a blank or variant-cased ` +
          'name mis-keys the scope lookup and the mcp_usage rollup.',
      )
    }
    // Scope is checked BEFORE the duplicate check so a def that is both
    // duplicated and unscoped reports the ungated problem, not just the name.
    if (!isMcpScope(def.scope)) {
      throw new Error(
        `[stateleg-tools] tool "${def.name}" declares an invalid scope ` +
          `${JSON.stringify(def.scope)} — every tool must declare exactly one of the ` +
          'MCP_SCOPES taxonomy values (src/server/mcp-commerce/scopes.ts).',
      )
    }
    // Same reasoning as the name check: a def with no handler registers
    // cleanly and then fails per-call at request time, after the gate has
    // already admitted the call and the usage row has been written.
    if (typeof def.run !== 'function') {
      throw new Error(
        `[stateleg-tools] tool "${def.name}" has no run handler — it would ` +
          'register successfully and fail only once a caller invoked it.',
      )
    }
    if (seen.has(def.name)) {
      throw new Error(
        `[stateleg-tools] duplicate tool name "${def.name}" in the tool registry — ` +
          'tool names must be unique or the scope lookup is ambiguous.',
      )
    }
    seen.add(def.name)
  }
}

/**
 * The same second gate, for the AD-9 provenance declaration.
 *
 * Separate from `assertToolScopes` rather than folded into it because the two
 * answer different questions ("may this caller run it" vs "can its answer be
 * cited") and an operator reading a boot failure needs to know which contract
 * was broken. Both run at module load, so either violation kills the process
 * before the port is bound.
 *
 * There is no default extractor and no empty-array default: a tool with no
 * `provenance` would register cleanly and then return uncitable results, which
 * is precisely the state this contract exists to make impossible.
 */
export function assertToolProvenance(
  defs: ReadonlyArray<ToolDef> = TOOL_DEFS,
): void {
  for (const def of defs) {
    if (typeof def.provenance !== 'function') {
      throw new Error(
        `[stateleg-tools] tool "${def.name}" declares no provenance extractor — ` +
          'every tool must map its result to citations (AD-9). There is no ' +
          'default-allow and no empty-array default.',
      )
    }
  }
}

assertToolScopes()
assertToolProvenance()

// Frozen after validation, at two levels — the array and each def's own
// properties. Two distinct holes:
//   - freezing the array stops a post-import push registering a tool that
//     `scopeForTool` can't resolve (the ungated-by-omission hole this story
//     closes);
//   - freezing each def stops a post-import `def.scope = 'money'`, which would
//     leave the def and the load-time SCOPE_BY_TOOL snapshot silently
//     disagreeing — the gate enforcing one scope while another is declared.
// NOT recursive: `def.inputSchema` and the zod instances inside it stay
// mutable. That is deliberate — zod objects carry internal state and are not
// safe to freeze — and it costs nothing here, because the gate keys only off
// `name` and `scope`, which are own properties of the frozen def.
for (const def of TOOL_DEFS) Object.freeze(def)
Object.freeze(TOOL_DEFS)

/** Name → declared scope. Built from the defs, never from a name pattern. */
const SCOPE_BY_TOOL: ReadonlyMap<string, McpScope> = new Map(
  TOOL_DEFS.map((def) => [def.name, def.scope]),
)

/**
 * Name → declared scope, for callers outside the registration closure.
 *
 * NOT the lookup the shipped gate reads: `registerStatelegTools` closes over
 * each `def` and gates on `def.scope` directly. This map is built from the same
 * frozen defs, so the two agree by construction (a test asserts it).
 *
 * Returns `undefined` for an unknown tool rather than a default scope: there is
 * no "allow" value to fall back to, so a caller that can't resolve a scope must
 * fail closed.
 */
export function scopeForTool(name: string): McpScope | undefined {
  return SCOPE_BY_TOOL.get(name)
}

/** How long a call waits on its usage row before answering anyway. */
const METERING_TIMEOUT_MS = 2_000

/**
 * Bound the metering await. The answer — a refusal or a settled execution — is
 * already decided by the time this runs, so a stalled sink must cost the caller
 * a log line, not their response. The timer is unref'd: a pending 2s wait must
 * never hold the process open.
 *
 * `stage` names which link 6 write stalled (`scope-rejection`, `call`), because
 * the two fire at different points of the pipeline and an operator chasing a
 * sick sink needs to know whether the tool ran.
 */
async function withMeteringTimeout(
  work: void | Promise<void> | undefined,
  tool: string,
  stage: 'scope-rejection' | 'call',
): Promise<void> {
  if (!work) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          // "Stopped waiting", NOT "gave up": the insert is never cancelled and
          // usually lands a moment later. An operator reconciling these lines
          // against `mcp_usage` must not read them as missing rows and backfill
          // duplicates.
          console.error(
            `[stateleg-mcp] ${stage} metering exceeded ${METERING_TIMEOUT_MS}ms ` +
              `(tool=${tool}) — answering the caller now; the usage write was not ` +
              `cancelled and may still land.`,
          )
          resolve()
        }, METERING_TIMEOUT_MS)
        // node only; the browser/worker return type has no unref.
        ;(timer as unknown as { unref?: () => void }).unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** How long a call waits on the rate-limit decision before failing closed. */
export const RATE_LIMIT_TIMEOUT_MS = 2_000

/**
 * Ask the injected limiter for a decision, bounded.
 *
 * A limiter that cannot answer in time is a REFUSAL, never an admit — a hung
 * DB connection must not become the way past the cap. The timeout answer is
 * `service_unavailable` rather than `rate_limited` because we genuinely do not
 * know whether the caller is over its limit, and telling it to wait until
 * midnight when it is not would be worse than telling it to retry shortly.
 *
 * The callback must return as soon as it has a DECISION and never wait on its
 * own metering (the transport detaches that write), so a stalled `mcp_usage`
 * sink cannot degrade a `rate_limited` answer into `service_unavailable` — the
 * same rule the scope gate follows with `withMeteringTimeout`.
 *
 * Exported for the timeout/throw tests: the branches that matter here are the
 * ones that only fire when the database is sick, which is exactly the state a
 * suite cannot reach through the real handler.
 */
export async function checkRateLimitBounded(
  ctx: StatelegToolContext,
  def: ToolDef,
): Promise<McpRateLimitDecision> {
  if (!ctx.onCheckRateLimit) return { allowed: true }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      ctx.onCheckRateLimit({ tool: def.name, scope: def.scope }),
      new Promise<McpRateLimitDecision>((resolve) => {
        timer = setTimeout(() => {
          console.error(
            `[stateleg-mcp] rate-limit check exceeded ${RATE_LIMIT_TIMEOUT_MS}ms ` +
              `(tool=${def.name}) — refusing the call; the window write was not ` +
              `cancelled and may still land.`,
          )
          resolve({
            allowed: false,
            code: 'service_unavailable',
            retryAfter: MCP_UNAVAILABLE_RETRY_SECONDS,
            scope: def.scope,
          })
        }, RATE_LIMIT_TIMEOUT_MS)
        // node only; the browser/worker return type has no unref.
        ;(timer as unknown as { unref?: () => void }).unref?.()
      }),
    ])
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`[stateleg-mcp] rate-limit check failed (tool=${def.name}):`, msg)
    return {
      allowed: false,
      code: 'service_unavailable',
      retryAfter: MCP_UNAVAILABLE_RETRY_SECONDS,
      scope: def.scope,
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Register every StateLeg tool on an McpServer, with uniform result + error
 * shaping. `ctx` is the per-request execution context (tenant identity, etc.);
 * the transport builds a fresh server per request and passes the resolved ctx,
 * so tenant identity is request-scoped, not baked into the process.
 */
export function registerStatelegTools(
  server: McpServer,
  ctx: StatelegToolContext = {},
): void {
  // "Registered" implies "scoped" by construction, so there is no runtime
  // check here: this loop and `SCOPE_BY_TOOL` read the same frozen `TOOL_DEFS`,
  // which `assertToolScopes()` already validated at module load. A guard here
  // could not fire — registering from one set while the gate reads another is
  // only possible if that single source is split, which the freeze prevents.
  // If a future change lets callers pass their own defs, the guard comes back.
  if (!ctx.demo && ctx.onFeedback && tierAllowsScope(ctx.tier, 'commodity')) registerFeedback(server, ctx.onFeedback)
  for (const def of TOOL_DEFS) {
    if (ctx.demo && !demoAllows(def.name, def.writes)) continue
    const track = Boolean(ctx.onFeedback) && !def.writes
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: track ? { ...def.inputSchema, intent: intentField } : def.inputSchema,
        annotations: def.writes
          ? { readOnlyHint: false, destructiveHint: Boolean(def.destructive), openWorldHint: true }
          : { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async (args, extra) => {
        // Link 3 of AD-8, ahead of `def.run` so a refused call makes no
        // substrate request. It sits here rather than in the HTTP handler
        // because the handler never sees a tool name — the SDK transport parses
        // JSON-RPC internally. Registration stays complete for all 25 tools so
        // an out-of-tier call gets a real `scope_not_in_tier` answer instead of
        // the SDK's generic unknown-tool error.
        if (!tierAllowsScope(ctx.tier, def.scope)) {
          // Metering must never convert a rejection into a failure, so a
          // throwing sink is logged and dropped — and a HANGING sink (a stalled
          // DB connection) must not hold the refusal the caller already earned,
          // so the await is bounded too.
          try {
            await withMeteringTimeout(
              ctx.onScopeRejected?.({ tool: def.name, scope: def.scope }),
              def.name,
              'scope-rejection',
            )
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            console.error(`[stateleg-mcp] scope-rejection metering failed:`, msg)
          }
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  mcpErrorEnvelope('scope_not_in_tier', { scope: def.scope }),
                ),
              },
            ],
            isError: true,
          }
        }
        // Link 4 of AD-8, strictly AFTER the scope gate and strictly BEFORE
        // `def.run`: an out-of-tier tool never touches the limiter (so probing
        // a scope you don't own cannot burn your own quota), and an admitted
        // call is counted before it executes — never refunded if it throws.
        const decision = await checkRateLimitBounded(ctx, def)
        if (!decision.allowed) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  mcpErrorEnvelope(decision.code, {
                    message: decision.message,
                    retryAfter: decision.retryAfter,
                    scope: decision.scope,
                  }),
                ),
              },
            ],
            isError: true,
          }
        }
        // Link 6 of AD-8 (the last link), on the settled path: the call cleared
        // both gates, so its OUTCOME is what gets metered. Unconditional and
        // last — the row is written after `def.run` has settled and never
        // before, so it records what actually happened rather than what was
        // attempted. The two rejection paths above return early, so exactly one
        // of the three writes fires per authenticated call.
        //
        // Bounded and try-caught exactly like the scope rejection, for the same
        // reason: metering must never change an outcome, so a throwing sink is
        // logged and dropped and a hanging one (a stalled DB connection) costs
        // a log line rather than the answer the caller already earned.
        const meter = async (outcome: McpSettledOutcome, quality?: Quality): Promise<void> => {
          try {
            await withMeteringTimeout(
              ctx.onCallSettled?.({ tool: def.name, scope: def.scope, ...outcome, ...(quality && { quality }) }),
              def.name,
              'call',
            )
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            console.error(`[stateleg-mcp] call metering failed (tool=${def.name}):`, msg)
          }
        }
        // The outcome is decided FIRST and metered once, outside the try that
        // classifies it. Metering from inside that try would let a failure
        // between `def.run` and the response — a `JSON.stringify` on a
        // circular or BigInt-bearing result, say — fall into the catch after an
        // `ok` row was already written, billing one call twice. Serializing
        // here also means a result that cannot be rendered is recorded as the
        // rejection the caller actually receives.
        //
        // The AD-9 envelope is built inside this SAME try, before the
        // serialization: a throwing extractor or a malformed entry is therefore
        // a tool failure like any other — one rejection, one usage row — and
        // never a half-cited success. This is the single choke point where the
        // envelope is applied; no `def.run` shapes its own.
        const started = performance.now()
        const id = track ? randomUUID() : undefined
        const { intent, ...input } = (args ?? {}) as Record<string, unknown>
        let separateId = false
        let signal: Quality['signal'] = 'failed'
        let diagnostic: Quality['diagnostic']
        let text: string
        let failed = false
        try {
          const data = await def.run(
            input,
            extra?.signal,
            ctx,
          )
          const provenance = def.provenance(data)
          assertProvenanceEntries(provenance, def.name)
          // `data ?? null`, never bare `data`: `JSON.stringify` DROPS a key whose
          // value is `undefined`, so a tool that resolved to nothing (a 204, an
          // empty substrate body) would ship `{"provenance":[…]}` with no
          // `result` key at all — a client reading `payload.result` would see
          // the envelope contract broken on exactly the responses it documents.
          const value = stripInternal(data) ?? null
          const result = id && value && typeof value === 'object' && !Array.isArray(value)
            ? { ...value, feedback_id: id } : value
          text = JSON.stringify({ result, provenance }, null, 2)
          if (id) {
            separateId = result === value
            diagnostic = resultDiagnostic(def.name, value)
            signal = resultSignal(def.name, value, diagnostic)
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (id && def.name === 'get_bill') {
            const http = err instanceof StatelegHttpError ? err : undefined
            const invalid = !isBillRef(input.bill_id) ||
              (input.session_code !== undefined && !normalizeSession(input.session_code))
            if (invalid || http?.status === 400 || http?.status === 422) diagnostic = 'invalid_reference'
            else diagnostic = http?.lookupMiss === 'bill' ? 'bill_not_found' : 'upstream_failure'
          } else if (id && def.name === 'resolve_committee') {
            diagnostic = 'upstream_failure'
          }
          text = `Tool "${def.name}" failed: ${msg}`
          if (id) text += '\nfeedback_id: ' + id
          failed = true
        }
        // The usage ledger has a closed error vocabulary. Keep the more specific
        // diagnosis in quality metadata, independent of quota and billing.
        const quality = id ? {
          id, signal, ...(diagnostic && { diagnostic }), intent: intent as Quality['intent'], runtimeMs: Math.round(performance.now() - started),
        } : undefined
        await meter(failed ? { outcome: 'rejected', errorCode: 'service_unavailable' } : { outcome: 'ok' }, quality)
        // Preserve the existing first JSON block even for bare arrays.
        const content = [{ type: 'text' as const, text }]
        if (separateId) content.push({ type: 'text', text: 'feedback_id: ' + id })
        return failed ? { content, isError: true } : { content }
      },
    )
  }
}
