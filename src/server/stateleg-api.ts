/**
 * Public read client for the stateleg-v2 platform-api.
 *
 * Only the public bill endpoints are ported here — auth-gated /me/* helpers
 * from the source live in legacy StateClaw and aren't needed by this screen.
 *
 * Base URL is `STATELEG_API_BASE` (default: local development server).
 */

import { cachedJsonRead, readCacheKey } from './read-cache'

const DEFAULT_BASE = 'http://localhost:3001'

export function statelegBase(): string {
  return process.env.STATELEG_API_BASE?.trim() || DEFAULT_BASE
}

export interface BillSummary {
  id: string
  bill_id: string
  chamber: 'H' | 'S' | string
  bill_type: string
  bill_number: number | string
  title: string
  introduced_date: string | null
  last_action_date: string | null
  status: string | null
  disposition: string | null
  session_code: string
  pdf_url: string | null
  /** Revision activity (2026-06-10). Optional: absent on platform-api deploys
   *  predating the field — the UI hides the cell rather than claiming 0. */
  amendment_count?: number
  version_count?: number
  /** Sponsor summary (2026-07-06). primary_sponsor is a FULL name;
   *  committee-filed bills report 0/null and carry filed_by instead. */
  sponsor_count?: number
  primary_sponsor?: string | null
  filed_by?: string | null
}

export interface BillListResponse {
  total: number
  limit: number
  offset: number
  bills: Array<BillSummary>
}

/**
 * A non-2xx answer from platform-api. The message is the historical
 * `stateleg <path> → <status>: <body>` sentence; `status` lets a caller tell an
 * explicit 404 from an outage without parsing it.
 */
export class StatelegHttpError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    message: string,
    readonly lookupMiss?: 'bill' | 'committee',
  ) {
    super(message)
    this.name = 'StatelegHttpError'
  }
}

/** The error `get` throws for `status` on `path`, body cut the same way. */
function httpError(path: string, status: number, body: string, statusText = ''): StatelegHttpError {
  // A missing route (including a proxy 404) is not a confirmed lookup miss.
  let miss: StatelegHttpError['lookupMiss']
  if (status === 404) {
    try {
      const detail = JSON.parse(body)?.detail
      const bill = /^\/api\/bills\/([^/?]+)(?:\?|$)/.exec(path)
      if (bill && detail === `Bill ${decodeURIComponent(bill[1])} not found`) {
        miss = 'bill'
        // Keep FastAPI's response byte-identical to the local visibility refusal.
        body = JSON.stringify({ detail })
      } else if (path.startsWith('/api/committees/resolve-alias?') &&
          typeof detail === 'string' && detail.startsWith('no alias for ')) {
        miss = 'committee'
      }
    } catch { /* non-JSON error response */ }
  }
  return new StatelegHttpError(status, path, `stateleg ${path} → ${status}: ${body.slice(0, 200) || statusText}`, miss)
}

/**
 * Every public platform-api read is a GET through here, so it goes through the
 * shared read cache (`read-cache.ts`): overlapping identical reads share one
 * request and a repeat inside the public TTL is answered from memory. Keyed on
 * the full URL, base included. Nothing tenant-scoped passes through `get`.
 */
async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  const url = `${statelegBase()}${path}`
  return cachedJsonRead<T>('public', readCacheKey('platform', url), async (s) => {
    const res = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: s,
      cache: 'no-store',
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw httpError(path, res.status, body, res.statusText)
    }
    return res
  }, signal)
}

export interface BillListParams {
  session_code?: string
  chamber?: 'H' | 'S'
  q?: string
  sponsor?: string
  /** Two-letter state scope ('AR' | 'MS' | 'ALL'); server defaults to AR. */
  jurisdiction?: string
  limit?: number
  offset?: number
}

export function listBills(
  params: BillListParams = {},
  signal?: AbortSignal,
): Promise<BillListResponse> {
  const qs = new URLSearchParams()
  if (params.session_code) qs.set('session_code', params.session_code)
  if (params.chamber) qs.set('chamber', params.chamber)
  if (params.q) qs.set('q', params.q)
  if (params.sponsor) qs.set('sponsor', params.sponsor)
  if (params.jurisdiction) qs.set('jurisdiction', params.jurisdiction)
  qs.set('limit', String(params.limit ?? 50))
  qs.set('offset', String(params.offset ?? 0))
  return get(`/api/bills?${qs.toString()}`, signal)
}

export interface BillSponsor {
  arkleg_member_id: string
  full_name: string
  party: string | null
  chamber: string | null
  district: string | null
  sponsor_type: string
}

export interface BillAction {
  action_date: string
  chamber: string | null
  action_code: string | null
  action_description: string
}

export type AmendmentStatus = 'filed' | 'adopted' | 'rejected' | 'withdrawn'

export interface BillAmendment {
  amendment_number: string
  chamber: string | null
  filed_date: string | null
  status: AmendmentStatus
  pdf_url: string | null
}

export interface BillVersion {
  /** Published stage: Draft / Introduced / Engrossed / Enrolled / Chaptered. */
  version_label: string
  /** Official ArkLeg PDF for this version (never an infra URL). */
  pdf_url: string | null
  filed_date: string | null
  /** LegiScan doc_id — the handle passed to the /diff and /text endpoints. */
  doc_id: number | null
  /** True when full text has been extracted and is diffable. */
  has_text: boolean
}

export interface BillDetail extends BillSummary {
  subtitle: string | null
  session: { code: string; year: number; name: string }
  sponsors: Array<BillSponsor>
  actions: Array<BillAction>
  amendments: Array<BillAmendment>
  /** LegiScan-ingested text versions; [] until the ingester has run. */
  versions: Array<BillVersion>
}

function measureQs(sessionCode?: string, jurisdiction?: string): string {
  const qs = new URLSearchParams()
  if (sessionCode) qs.set('session_code', sessionCode)
  // Measure-number lookups are jurisdiction-scoped server-side (default AR):
  // bill numbers AND session codes repeat across states.
  if (jurisdiction) qs.set('jurisdiction', jurisdiction)
  const s = qs.toString()
  return s ? `?${s}` : ''
}

/* ── Bill references ────────────────────────────────────────────────────────
 *
 * Every `/api/bills/{bill_id}...` read takes the id from a caller, so the id is
 * checked before it becomes a path segment. Only a measure number ("HB1001",
 * "SB 12", "H.1") or a bill UUID passes. Everything else is refused here with
 * no request made: `.` and `..` would be normalized by the URL parser into a
 * different route, and a literal like `hidden` names a sibling route
 * (`GET /api/bills/hidden`) rather than a bill.
 */

const MEASURE_REF_RE = /^[A-Za-z]{1,4}[\s.\-]?\d{1,6}$/
const UUID_REF_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const INVALID_BILL_REF_MESSAGE = 'bill_id must be a measure number like HB1001 or a bill UUID.'

/** True for a measure number or a bill UUID, the only ids a bill route takes. */
export function isBillRef(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const v = raw.trim()
  return MEASURE_REF_RE.test(v) || UUID_REF_RE.test(v)
}

/** The trimmed bill id, or a thrown refusal before any request is made. */
export function assertBillRef(raw: unknown): string {
  if (!isBillRef(raw)) throw new Error(INVALID_BILL_REF_MESSAGE)
  return raw.trim()
}

// Validate before compacting punctuation so invalid path segments stay invalid.
export function canonicalBillRef(raw: unknown): string {
  const ref = assertBillRef(raw)
  return UUID_REF_RE.test(ref) ? ref : normalizeMeasureRef(ref)
}

/** `/api/bills/{id}{suffix}?session_code=&jurisdiction=` for a checked id. */
export function billPath(billId: string, suffix: '' | '/votes' | '/code-context', sessionCode?: string, jurisdiction?: string): string {
  return `/api/bills/${encodeURIComponent(assertBillRef(billId))}${suffix}${measureQs(sessionCode, jurisdiction)}`
}

/** `/api/bills/{id}/diff?from_doc=&to_doc=&session_code=&jurisdiction=` for a checked id. */
export function billDiffPath(billId: string, fromDoc: number, toDoc: number, sessionCode?: string, jurisdiction?: string): string {
  const qs = new URLSearchParams({
    from_doc: String(fromDoc),
    to_doc: String(toDoc),
  })
  if (sessionCode) qs.set('session_code', sessionCode)
  if (jurisdiction) qs.set('jurisdiction', jurisdiction)
  return `/api/bills/${encodeURIComponent(assertBillRef(billId))}/diff?${qs.toString()}`
}

/**
 * Exactly what platform-api answers for a bill it cannot find on `path`
 * (FastAPI `HTTPException(404, f"Bill {bill_id} not found")`), thrown the way
 * `get` throws it. A hidden bill is refused with this, so its answer cannot be
 * told apart from an unknown bill's.
 */
export function billNotFoundError(path: string, billId: string): StatelegHttpError {
  return httpError(path, 404, JSON.stringify({ detail: `Bill ${billId.trim()} not found` }))
}

/** True when `err` is platform-api's explicit 404. */
export function isNotFoundError(err: unknown): boolean {
  return err instanceof StatelegHttpError && err.status === 404
}

export function getBill(
  billId: string,
  sessionCode?: string,
  signal?: AbortSignal,
  jurisdiction?: string,
): Promise<BillDetail> {
  // Async so a refused id is a rejection, like every other failure here.
  return Promise.resolve().then(() => get<BillDetail>(billPath(billId, '', sessionCode, jurisdiction), signal))
}

/* ── Operator-hidden bills (stateleg-v2 W106E) ─────────────────────────────
 *
 * An operator can hide a bill (`hide_bill`, e.g. a clerk's "SB1 TEST BILL FOR
 * ENGROSSING"). platform-api leaves hidden bills out of every list and serves
 * `GET /api/bills/hidden` (`{refs: ["2027R:SB1"]}`) for clients that build
 * their own lists. This server checks the same list on top, so a bill never
 * reaches an AI answer while hidden, even from a platform deploy that predates
 * the filter or a cached copy. The list is read through the public read cache;
 * when it cannot be read, the row flags and the test-bill title still apply.
 */

export interface HiddenBillsResponse {
  refs: Array<string>
}

/**
 * A measure number in one canonical form: upper case, no spaces, dots or
 * dashes, no leading zeros on the number. "sb 01", "S.B.-1" and "SB1" all
 * become "SB1", so a hidden ref matches however either side spelled it.
 */
export function normalizeMeasureRef(billId: string | null | undefined): string {
  const compact = (billId ?? '').replace(/[\s.\-]+/g, '').toUpperCase()
  const m = /^([A-Z]+)0*(\d+)$/.exec(compact)
  return m ? `${m[1]}${m[2]}` : compact
}

/** "2027R:SB1" for session "2027r" and bill "SB 01": the form the hidden list is matched in. */
export function billRefKey(sessionCode: string | null | undefined, billId: string | null | undefined): string {
  return `${(sessionCode ?? '').trim().toUpperCase()}:${normalizeMeasureRef(billId)}`
}

/** A clerk's engrossing test bill. Narrow on purpose: no real Arkansas bill is titled this way. */
const TEST_BILL_TITLE = /^\s*TEST BILL\b|\bTEST BILL FOR ENGROSSING\b/i

/** A two-letter state prefix on a ref: "AR:2027R:SB1". */
const JURISDICTION_PREFIX_RE = /^[A-Za-z]{2}$/

/**
 * One hidden-list entry in the form `billIsHidden` matches: "SESSION:MEASURE"
 * (with any `bill:` and state prefix dropped), or an upper-case bill UUID.
 * Null for an entry that is neither.
 */
export function normalizeHiddenRef(raw: string): string | null {
  const r = raw.trim().replace(/^bill:/i, '')
  if (!r) return null
  if (UUID_REF_RE.test(r)) return r.toUpperCase()
  let parts = r.split(':').map((p) => p.trim())
  if (parts.length === 3 && JURISDICTION_PREFIX_RE.test(parts[0])) parts = parts.slice(1)
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null
  return billRefKey(parts[0], parts[1])
}

/**
 * The last hidden list read successfully. An outage of the list (5xx, network,
 * timeout, a malformed body) keeps serving it, so a bill an operator hid does
 * not come back into answers just because one read failed.
 */
let lastKnownHiddenRefs: ReadonlySet<string> | null = null

/** Test seam: forget the last-known-good hidden list. */
export function resetHiddenBillRefsForTesting(): void {
  lastKnownHiddenRefs = null
}

/**
 * The operator-hidden bill refs, normalized.
 *
 * An explicit 404 means the platform deploy predates the list (W106E), so
 * nothing is hidden beyond what the platform itself filters. Any other failure
 * answers with the last list read successfully; with none read yet in this
 * process it answers empty, and the platform's own filter, the row flags and
 * the test-bill title still apply.
 */
export async function hiddenBillRefs(signal?: AbortSignal): Promise<ReadonlySet<string>> {
  try {
    const res = await get<HiddenBillsResponse>('/api/bills/hidden', signal)
    if (!Array.isArray(res?.refs)) throw new Error('stateleg /api/bills/hidden → malformed body')
    const refs = new Set<string>()
    for (const r of res.refs) {
      if (typeof r !== 'string') continue
      const key = normalizeHiddenRef(r)
      if (key) refs.add(key)
    }
    lastKnownHiddenRefs = refs
    return refs
  } catch (err) {
    if (signal?.aborted) throw err
    if (isNotFoundError(err)) {
      lastKnownHiddenRefs = new Set()
      return lastKnownHiddenRefs
    }
    console.warn(
      `[stateleg-api] hidden bill list unreadable; serving ${lastKnownHiddenRefs ? 'the last-known list' : 'an empty list'}:`,
      err instanceof Error ? err.message : String(err),
    )
    return lastKnownHiddenRefs ?? new Set()
  }
}

/**
 * True while a bill must not be shown: a hidden flag on the row itself, its id
 * or ref on the operator-hidden list, or a clerk's test-bill title.
 */
export function billIsHidden(
  bill: {
    id?: string | null
    bill_id?: string | null
    session_code?: string | null
    title?: string | null
    hidden?: unknown
    is_hidden?: unknown
    session?: { code?: string | null } | null
  },
  hiddenRefs: ReadonlySet<string>,
): boolean {
  if (bill.hidden === true || bill.is_hidden === true) return true
  if (typeof bill.title === 'string' && TEST_BILL_TITLE.test(bill.title)) return true
  if (typeof bill.id === 'string' && bill.id.trim() && hiddenRefs.has(bill.id.trim().toUpperCase())) return true
  const session = str(bill.session_code) || str(bill.session?.code) || null
  const measure = str(bill.bill_id)
  return Boolean(session && measure && hiddenRefs.has(billRefKey(session, measure)))
}

/** A trimmed string, or '' for anything else (rows are untrusted JSON). */
function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : ''
}

/**
 * The picker shape: what the version rail needs to LABEL a choice.
 *
 * Deliberately narrower than `DiffVersionRef` below. This one is built from the
 * `versions` array on a `BillDetail` (where `doc_id` really can be null — a
 * version row the ingester has seen but not yet resolved), so widening the diff
 * response never changes what the picker has to defend against.
 */
export interface VersionRef {
  doc_id: number | null
  version_label: string
  filed_date: string | null
}

/**
 * One side of a diff, plus the provenance of the document that was compared.
 *
 * Mirrors the substrate's `DiffVersionRef` (`bills.py`) field for field. Every
 * locator here is served VERBATIM from a stored column, which is the whole
 * reason this type exists separately from `VersionRef`: a citation of a redline
 * has to point at the actual PDF that was diffed, not at a link composed from a
 * measure number.
 *
 * `doc_id` and `retrieved_at` are non-null because the substrate only ever
 * builds this ref for a side it resolved by an exact `doc_id ==` match that had
 * an 'ok' text row. The two URL fields are the genuinely optional ones.
 */
export interface DiffVersionRef {
  /** LegiScan doc_id — the stable handle the /text and /diff endpoints take. */
  doc_id: number
  version_label: string
  filed_date: string | null
  /** Official ArkLeg PDF link as stored on `bill_versions`. */
  pdf_url: string | null
  /** The pdf_url actually fetched, as recorded at fetch time. */
  source_url: string | null
  /** When the source document was pulled off ArkLeg. */
  retrieved_at: string
  char_count: number
}

export interface BillDiffSummary {
  added: number
  removed: number
  changed: number
  unchanged: number
  changed_pct: number
}

export type DiffOp = 'equal' | 'insert' | 'delete' | 'replace'

export interface BillDiffSegment {
  op: DiffOp
  old_lines: Array<string>
  new_lines: Array<string>
  /** Word-level tokens, one list per line; present only on 1:1 `replace`. */
  inline?: Array<Array<{ op: 'equal' | 'delete' | 'insert'; text: string }>>
}

/**
 * The five distinct facts behind "we cannot diff this pair", mirroring the
 * substrate's `DiffUnavailableReason`. They stay distinct because "we do not
 * hold this version", "we never pulled its text", "the pull failed" and "the
 * document had no extractable text" are different answers, and a consumer has
 * to be able to tell them apart.
 */
export type BillDiffUnavailableReason =
  | 'version_not_found'
  | 'text_not_extracted'
  | 'text_extract_failed'
  | 'text_empty'
  | 'same_version'

/**
 * An availability envelope around a version-to-version redline — the substrate's
 * `BillDiffOut`, mirrored exactly.
 *
 * This used to declare `summary` and `segments` as non-null and omit the
 * envelope entirely, which meant an UNAVAILABLE diff (a 200 the substrate
 * returns deliberately, for a version whose text was never extracted) read to
 * every consumer as a successful one and crashed on `diff.summary.added`. The
 * substrate's own rule is the reason the payload halves are nullable together:
 * an unavailable diff carries NO payload at all — never `[]`, which reads as
 * "nothing changed", which is a different fact.
 *
 * Do not narrow this by hand at a call site. `isAvailableBillDiff` is the one
 * place that decision is made.
 */
export interface BillDiff {
  available: boolean
  /** Null when available. */
  reason: BillDiffUnavailableReason | null
  /** The substrate's own sentence for `reason`; relay it, never rewrite it. */
  message: string | null
  from_version: DiffVersionRef | null
  to_version: DiffVersionRef | null
  summary: BillDiffSummary | null
  segments: Array<BillDiffSegment> | null
}

/** A `BillDiff` that really carries a redline — the only shape worth rendering. */
export type AvailableBillDiff = BillDiff & {
  summary: BillDiffSummary
  segments: Array<BillDiffSegment>
}

/**
 * The ONE narrowing guard for "is this diff usable". Every consumer — the MCP
 * tool, the engrossment reader, the scoped-chat context builder — goes through
 * here, so "usable" cannot mean three slightly different things in three files.
 *
 * It checks the PAYLOAD first and the flag second, and tolerates a missing
 * `available` (a platform-api deploy predating the field would omit it) while
 * always honoring an explicit `false`. A diff that says it is available but
 * carries no payload is not usable either, whatever the flag claims.
 *
 * Every summary counter a consumer RENDERS is checked for a NUMBER rather than
 * for mere presence: they go straight into a sentence, so a partial summary
 * would put "+undefined added" or "undefined% changed" in front of a reader or
 * into a model's context, which is a fabricated claim about the bill. That is
 * why `changed_pct` is in the list too — the reader's meta strip and the
 * scoped-chat record both print it, so it is exactly as load-bearing as the
 * three line counters. An empty `segments` list still passes here — emptiness is
 * a fact each consumer decides how to report, and all of ours report it as "no
 * redline", never as "nothing changed".
 *
 * `Number.isFinite` and not `typeof === 'number'`: `NaN` and `Infinity` are both
 * typed `number` and both reach a sentence intact, so a summary carrying them
 * prints "NaN% changed" to a reader and into the model's context — the same
 * fabrication the presence check was tightened to stop. Negatives are rejected
 * for the same reason: "−(−1) removed" is not a fact about a bill.
 *
 * The SEGMENTS are shape-checked too, because they reach a sentence as directly
 * as the counters do: `segmentsToRows` / `segmentsToEngrossment` iterate
 * `old_lines` / `new_lines` and print them to a human, so one malformed element
 * (a `null`, or an object missing a side) throws inside the reader's `useMemo`
 * and takes the bill page down. This is the ONE decision point for "usable", so
 * "usable" has to mean the payload can actually be walked.
 */
export function isAvailableBillDiff(
  d: BillDiff | null | undefined,
): d is AvailableBillDiff {
  return (
    d != null &&
    // Only a genuine boolean `true` (or the field being absent on an older
    // deploy) counts as available: `available !== false` also admitted a string
    // `'false'`, which is wider tolerance than a missing field needs.
    (d.available === true || d.available === undefined || d.available === null) &&
    d.summary != null &&
    isCount(d.summary.added) &&
    isCount(d.summary.removed) &&
    isCount(d.summary.changed) &&
    isCount(d.summary.changed_pct) &&
    Array.isArray(d.segments) &&
    d.segments.every(isWalkableSegment)
  )
}

/** A counter that can be printed as a fact: finite, non-negative, a number. */
function isCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0
}

/** A segment both renderers can walk without throwing. */
function isWalkableSegment(s: unknown): s is BillDiffSegment {
  if (s == null || typeof s !== 'object') return false
  const seg = s as Partial<BillDiffSegment>
  return (
    typeof seg.op === 'string' &&
    Array.isArray(seg.old_lines) &&
    Array.isArray(seg.new_lines)
  )
}

export interface BillVersionText {
  doc_id: number
  version_label: string
  filed_date: string | null
  char_count: number
  text: string
}

/** Full extracted text of one published bill version (404 if not extracted). */
export function getBillVersionText(
  billId: string,
  docId: number,
  sessionCode?: string,
  signal?: AbortSignal,
  jurisdiction?: string,
): Promise<BillVersionText> {
  return Promise.resolve().then(() =>
    get<BillVersionText>(
      `/api/bills/${encodeURIComponent(assertBillRef(billId))}/versions/${encodeURIComponent(String(docId))}/text${measureQs(sessionCode, jurisdiction)}`,
      signal,
    ),
  )
}

/** One word-level token of a current-vs-proposed redline. */
export interface CodeDiffToken {
  /** equal | delete (current side) | insert (proposed side) */
  op: 'equal' | 'delete' | 'insert'
  text: string
}

/** A current-vs-proposed statute redline, computed substrate-side. */
export interface CodeDiff {
  /** highlight = render with changed words marked; plain = too changed to redline, show side by side. */
  mode: 'highlight' | 'plain'
  changed_pct: number
  /** Did the substrate scope the current text to the named subdivision for a fair before/after? */
  subdivision_anchored: boolean
  /** The current text actually compared (subdivision-scoped, or the whole section). */
  current_compare_text: string
  added_words: number
  removed_words: number
  /** Present only in 'highlight' mode; null when suppressed ('plain'). */
  current_tokens: Array<CodeDiffToken> | null
  proposed_tokens: Array<CodeDiffToken> | null
}

/** One Arkansas Code reference a bill makes, with the current statute it edits. */
export interface BillCodeContextBlock {
  bill_section_no: number
  /** Canonical A.C.A. citation, e.g. "26-52-302". */
  citation: string
  /** Section caption, e.g. "Additional taxes levied." (null when unknown). */
  heading: string | null
  subdivision: string
  /** amend | repeal | add_subdivision | add_section | add_chapter | add_subchapter */
  operation: string
  /** resolved | unavailable | creates_new */
  ref_state: string
  /** Current statutory text the bill edits; null when unavailable or new law. */
  current_code_text: string | null
  current_code_source: string | null
  /** The bill's proposed new statutory text (amend/add); null for repeal. */
  bill_new_text: string | null
  /** Deterministic, fabrication-free plain-English "what changes" line. */
  change_summary: string | null
  /** Current-vs-proposed redline; null when there's nothing to diff. */
  diff: CodeDiff | null
  /** "[cite:code:<citation>]" when resolved, else null. */
  cite_token: string | null
  source_url: string | null
  edition: string
  note: string | null
}

export interface BillCodeContext {
  bill_id: string
  version_label: string | null
  doc_id: number | null
  meta: Record<string, unknown>
  blocks: Array<BillCodeContextBlock>
}

/**
 * Resolve a bill's "Arkansas Code Sec. X is amended..." references to the current
 * statute it edits, so a summary can explain the real change (not just the bill
 * paragraph). Arkansas-only; the substrate is honest about sections the
 * public-domain edition can't supply (ref_state='unavailable') and never fabricates.
 */
export function getBillCodeContext(
  billId: string,
  sessionCode?: string,
  signal?: AbortSignal,
  jurisdiction?: string,
): Promise<BillCodeContext> {
  return Promise.resolve().then(() => get<BillCodeContext>(billPath(billId, '/code-context', sessionCode, jurisdiction), signal))
}

/**
 * A version-to-version redline, or null.
 *
 * Typed nullable deliberately: this is untrusted JSON off an HTTP boundary, and a
 * 200 whose body is `null` (an edge/proxy answer, a body-dropping deploy) parses
 * to exactly that. Every consumer already routes through `isAvailableBillDiff`,
 * which accepts null, so the honest type costs nothing and keeps the null case
 * from being written off as impossible.
 */
export function getBillDiff(
  billId: string,
  fromDoc: number,
  toDoc: number,
  sessionCode?: string,
  signal?: AbortSignal,
  jurisdiction?: string,
): Promise<BillDiff | null> {
  return Promise.resolve().then(() => get<BillDiff | null>(billDiffPath(billId, fromDoc, toDoc, sessionCode, jurisdiction), signal))
}

export interface Committee {
  id: string
  name: string
  chamber: string
  arkleg_committee_id: string
}

export interface HearingBill {
  id: string
  bill_id: string
  title: string
  session_code: string
}

export interface HearingSummary {
  id: string
  arkleg_meeting_id: string
  // Two-letter state ('AR' | 'MS'). Optional for older API deploys.
  jurisdiction?: string
  meeting_date: string
  committee: Committee | null
  location: string | null
  description: string | null
  is_legislative: boolean
  is_cancelled: boolean
  bills: Array<HearingBill>
  // True when an agenda exists (PDF discovered or bills attached) even if no
  // bills are on it — interim/study meetings. Optional: absent on platform-api
  // deploys predating the field, so treat undefined as "unknown".
  has_agenda?: boolean
}

export interface HearingListResponse {
  total: number
  limit: number
  offset: number
  hearings: Array<HearingSummary>
}

/** What the committee did to an agenda bill on the meeting date — the real
 *  committee outcome (Do Pass / reported / re-referred). AR committees voice-vote,
 *  so the action text IS the recorded outcome (there's no per-member roll call). */
export interface HearingCommitteeAction {
  action_date: string
  chamber: string | null
  action_description: string | null
}

export interface HearingAgendaItem {
  item_order: number
  bill_subtitle: string | null
  bill: HearingBill | null
  // Optional: absent on platform-api deploys predating the committee-outcome field.
  committee_actions?: Array<HearingCommitteeAction>
}

// A file posted for the meeting on ArkLeg's attachments modal — exhibit,
// agency letter, report, draft minutes. Distinct from the agenda PDF.
// `has_text` = the substrate extracted text for it (full text lives behind
// /api/hearings/{id}/documents/{doc_id}, not fetched by the app yet).
export interface HearingDocument {
  id: string
  label: string
  url: string
  file_type: string | null
  has_text: boolean
  // True when the raw PDF is archived in OUR object storage — the /file
  // endpoint serves our copy (else it redirects to the arkleg source).
  // Optional for older platform-api deploys.
  archived?: boolean
}

export interface HearingDetail extends HearingSummary {
  // Deterministic `YYYY-MM-DD-<committee-slug>` shared with a media recording's
  // `arkleg_hearing_slug`. The detail view uses it to recover this meeting's
  // recording when the media→platform link hasn't been resolved yet. Optional
  // for older platform-api deploys predating the field.
  arkleg_hearing_slug?: string | null
  agenda: Array<HearingAgendaItem>
  agenda_pdf_url: string | null
  // Meeting documents (exhibits etc.) from the arkleg attachments modal.
  // Optional for older platform-api deploys predating the field.
  documents?: Array<HearingDocument>
  // Full text extracted from the agenda PDF, when available. Lets the detail
  // page show what's on a bill-less agenda. Optional for older API deploys.
  agenda_text?: string | null
  // Bills currently referred to this meeting's committee — NOT a posted agenda
  // (MS publishes a schedule but no per-meeting docket). Render clearly labeled.
  // `_total` is the full count; `committee_bill_load` is capped. Optional for
  // older API deploys.
  committee_bill_load?: Array<HearingBill>
  committee_bill_load_total?: number
}

export interface HearingListParams {
  upcoming?: boolean
  chamber?: 'H' | 'S' | 'J'
  /** True → committee hearings/floor sessions only; false → the rest (room
   *  reservations, press conferences). Omit for both. */
  legislative?: boolean
  /** Two-letter state scope; server defaults to AR. */
  jurisdiction?: string
  limit?: number
  offset?: number
}

export function listHearings(
  params: HearingListParams = {},
  signal?: AbortSignal,
): Promise<HearingListResponse> {
  const qs = new URLSearchParams()
  qs.set('upcoming', String(params.upcoming ?? true))
  if (params.chamber) qs.set('chamber', params.chamber)
  if (params.legislative != null) qs.set('legislative', String(params.legislative))
  if (params.jurisdiction) qs.set('jurisdiction', params.jurisdiction)
  qs.set('limit', String(params.limit ?? 50))
  qs.set('offset', String(params.offset ?? 0))
  return get(`/api/hearings?${qs.toString()}`, signal)
}

export function getHearing(
  hearingId: string,
  signal?: AbortSignal,
): Promise<HearingDetail> {
  return get(`/api/hearings/${encodeURIComponent(hearingId)}`, signal)
}

/** The reading copy of a meeting document — OUR archived PDF when one
 *  exists, otherwise the endpoint 307s to the arkleg source (never a dead
 *  link). The document's `url` stays the citation; this is what to open. */
export function hearingDocumentFileUrl(hearingId: string, documentId: string): string {
  return `${statelegBase()}/api/hearings/${encodeURIComponent(hearingId)}/documents/${encodeURIComponent(documentId)}/file`
}

/* ── Sessions ─────────────────────────────────────────────────────────────
 * `/api/sessions` returns a bare array ordered by latest activity then year.
 * `start_date`/`end_date` are null in practice — derive session state from
 * `latest_action_date` (see src/lib/stategov-session.ts).
 */

export interface SessionStats {
  code: string
  year: number
  name: string
  session_type: string
  start_date: string | null
  end_date: string | null
  bill_count: number
  latest_action_date: string | null
}

export function listSessions(
  jurisdiction?: string,
  signal?: AbortSignal,
): Promise<Array<SessionStats>> {
  const qs = jurisdiction ? `?jurisdiction=${encodeURIComponent(jurisdiction)}` : ''
  return get(`/api/sessions${qs}`, signal)
}

/* ── Legislators ──────────────────────────────────────────────────────────
 * `/api/legislators` returns a bare array (no total/limit envelope).
 * Verified upstream (2026-05-19): `q`, `limit`, `offset` work; `chamber`
 * returns an empty set and `party` is ignored — chamber/party filtering must
 * be done client-side on the full roster (~134 members, cheap to fetch).
 */

export interface LegislatorSummary {
  id: string
  arkleg_member_id: string
  full_name: string
  chamber: 'H' | 'S' | string
  party: 'R' | 'D' | string | null
  district: string | null
}

export interface LegislatorBill {
  bill_id: string
  title: string
  last_action_date: string | null
  status: string | null
  disposition: string | null
  session_code: string
  sponsor_type: string
}

export interface LegislatorDetail extends LegislatorSummary {
  first_name: string
  last_name: string
  bills: Array<LegislatorBill>
}

export interface LegislatorListParams {
  q?: string
  /** Two-letter state scope; server defaults to AR. */
  jurisdiction?: string
  limit?: number
  offset?: number
}

export function listLegislators(
  params: LegislatorListParams = {},
  signal?: AbortSignal,
): Promise<Array<LegislatorSummary>> {
  const qs = new URLSearchParams()
  if (params.q) qs.set('q', params.q)
  if (params.jurisdiction) qs.set('jurisdiction', params.jurisdiction)
  if (params.limit != null) qs.set('limit', String(params.limit))
  if (params.offset != null) qs.set('offset', String(params.offset))
  const s = qs.toString()
  return get(`/api/legislators${s ? `?${s}` : ''}`, signal)
}

export function getLegislator(
  legislatorId: string,
  signal?: AbortSignal,
): Promise<LegislatorDetail> {
  return get(`/api/legislators/${encodeURIComponent(legislatorId)}`, signal)
}

/** One committee a legislator serves on (from the scraped ArkLeg roster). */
export interface LegislatorCommittee {
  committee_id: string
  name: string | null
  chamber: string | null
  /** chair | co_chair | vice_chair | member */
  role: string
}

export interface LegislatorCommitteesResponse {
  legislator_id: string
  full_name: string | null
  committees: Array<LegislatorCommittee>
}

/** The committees a legislator currently serves on — powers the home's
 *  committee auto-personalization for a member tenant. */
export function getLegislatorCommittees(
  legislatorId: string,
  signal?: AbortSignal,
): Promise<LegislatorCommitteesResponse> {
  return get(`/api/legislators/${encodeURIComponent(legislatorId)}/committees`, signal)
}

/* ── Roll-call votes ──────────────────────────────────────────────────────
 * Public, cited vote records. ArkLeg position codes: Y (yea), N (nay),
 * P (present), NV (non-voting), E (excused) — these are politically distinct
 * (see anomalies `_explainer`); never collapse NV/P/E into "abstain".
 */

export type VotePosition = 'Y' | 'N' | 'P' | 'NV' | 'E' | string

export interface VoteMemberPosition {
  arkleg_member_id: string
  full_name: string
  party: string | null
  chamber: string | null
  district: string | null
  position: VotePosition
}

export interface RollCallSummary {
  vote_id: string
  chamber: string
  arkleg_rcs: string
  vote_date: string | null
  yeas: number
  nays: number
  present: number
  non_voting: number
  excused: number
  /** ArkLeg roll-call source URL — the citation for this vote. */
  source_url: string | null
  members: Array<VoteMemberPosition>
}

export interface BillVotes {
  votes: Array<RollCallSummary>
}

export function getBillVotes(
  billId: string,
  sessionCode?: string,
  signal?: AbortSignal,
  jurisdiction?: string,
): Promise<BillVotes> {
  return Promise.resolve().then(() => get<BillVotes>(billPath(billId, '/votes', sessionCode, jurisdiction), signal))
}

export interface LegislatorVoteRow {
  vote_id: string
  bill_id: string
  bill_title: string | null
  session_code: string
  chamber: string
  arkleg_rcs: string
  vote_date: string | null
  yeas: number
  nays: number
  present: number
  non_voting: number
  excused: number
  /** This legislator's position on the roll call. */
  position: VotePosition
  source_url: string | null
}

export interface LegislatorVotes {
  votes: Array<LegislatorVoteRow>
}

export interface LegislatorVotesParams {
  session_code?: string
  limit?: number
}

export function getLegislatorVotes(
  legislatorId: string,
  params: LegislatorVotesParams = {},
  signal?: AbortSignal,
): Promise<LegislatorVotes> {
  const qs = new URLSearchParams()
  if (params.session_code) qs.set('session_code', params.session_code)
  if (params.limit != null) qs.set('limit', String(params.limit))
  const s = qs.toString()
  return get(
    `/api/legislators/${encodeURIComponent(legislatorId)}/votes${s ? `?${s}` : ''}`,
    signal,
  )
}

/* ── Anomalies ────────────────────────────────────────────────────────────
 * Public feed of unusual legislative behavior (sponsor_surge, cosponsor_cluster,
 * voted_against_own_bill, voted_against_own_caucus). Each row carries a plain-
 * English `explainer` and the resolved legislator/bill context the rule cites.
 */

export interface AnomalyLegislatorBrief {
  arkleg_member_id: string
  full_name: string
  chamber: string | null
  party: string | null
  district: string | null
}

export interface AnomalyBillBrief {
  bill_id: string
  title: string | null
  session_code: string
  introduced_date: string | null
}

export interface Anomaly {
  id: string
  rule: string
  surfaced_at: string
  payload: Record<string, unknown>
  legislator: AnomalyLegislatorBrief | null
  legislators: Array<AnomalyLegislatorBrief>
  bills: Array<AnomalyBillBrief>
  /** Plain-English description of why this was surfaced — safe to show users. */
  explainer: string
}

export interface AnomalyListParams {
  rule?: string
  limit?: number
  offset?: number
}

export function listAnomalies(
  params: AnomalyListParams = {},
  signal?: AbortSignal,
): Promise<Array<Anomaly>> {
  const qs = new URLSearchParams()
  if (params.rule) qs.set('rule', params.rule)
  if (params.limit != null) qs.set('limit', String(params.limit))
  if (params.offset != null) qs.set('offset', String(params.offset))
  const s = qs.toString()
  return get(`/api/anomalies${s ? `?${s}` : ''}`, signal)
}

/* ── Committees ───────────────────────────────────────────────────────────
 * Alias resolution (raw committee name → canonical committee_id) + the
 * public agenda-differential: which bills were added/removed on a committee's
 * upcoming agendas between the two most recent snapshots.
 */

export interface CommitteeAlias {
  committee_id: string
  canonical_name: string
  session_id: string
  alias_source: string
}

/** Resolve a committee name to its canonical `committee_id`. 404s on no match. */
export function resolveCommitteeAlias(
  name: string,
  signal?: AbortSignal,
): Promise<CommitteeAlias> {
  return get(
    `/api/committees/resolve-alias?name=${encodeURIComponent(name)}`,
    signal,
  )
}

export interface AgendaChangeBill {
  bill_id: string
  title: string | null
}

export interface MeetingAgendaChange {
  meeting_id: string
  arkleg_meeting_id: string
  meeting_date: string
  committee_name: string | null
  /** Capture time of the newest snapshot — when the change was detected. */
  detected_at: string
  added: Array<AgendaChangeBill>
  removed: Array<AgendaChangeBill>
}

export interface CommitteeAgendaChanges {
  committee_id: string
  changes: Array<MeetingAgendaChange>
}

export interface CommitteeAgendaChangesParams {
  /** Forward horizon in days for upcoming meetings (default 14). */
  days?: number
  limit?: number
}

export function getCommitteeAgendaChanges(
  committeeId: string,
  params: CommitteeAgendaChangesParams = {},
  signal?: AbortSignal,
): Promise<CommitteeAgendaChanges> {
  const qs = new URLSearchParams()
  if (params.days != null) qs.set('days', String(params.days))
  if (params.limit != null) qs.set('limit', String(params.limit))
  const s = qs.toString()
  return get(
    `/api/committees/${encodeURIComponent(committeeId)}/agenda-changes${s ? `?${s}` : ''}`,
    signal,
  )
}

export interface CommitteeMember {
  legislator_id: string
  arkleg_member_id: string
  full_name: string
  party: string | null
  chamber: string | null
  district: string | null
  /** chair | co_chair | vice_chair | member */
  role: string
}

export interface CommitteeMembers {
  committee_id: string
  committee_name: string | null
  members: Array<CommitteeMember>
}

export function getCommitteeMembers(
  committeeId: string,
  signal?: AbortSignal,
): Promise<CommitteeMembers> {
  return get(
    `/api/committees/${encodeURIComponent(committeeId)}/members`,
    signal,
  )
}

// ---------------------------------------------------------------------------
// Semantic search (substrate pgvector; specs/omni-semantic-search.md)
// ---------------------------------------------------------------------------

export interface SemanticBillHit {
  id: string
  bill_id: string
  session_code: string
  jurisdiction: string
  title: string | null
  status: string | null
  disposition: string
  introduced_date: string | null
  last_action_date: string | null
  /** Cosine similarity — comparable only within one response. */
  score: number
  /** Which corpus row matched: 'title' | 'version_text'. */
  matched_on: string
  /** Real bill-text excerpt for version_text matches (never fabricated). */
  snippet: string | null
}

export interface SemanticBillSearchResponse {
  query: string
  model: string
  hits: Array<SemanticBillHit>
}

/**
 * Meaning-ranked bill search over the substrate's embedding index. 503 when
 * the embedder (Samson) is unreachable — callers MUST degrade to keyword,
 * never surface an error (the aggregator's degraded-provider path).
 */
export function searchBillsSemantic(
  params: { q: string; jurisdiction?: string; limit?: number },
  signal?: AbortSignal,
): Promise<SemanticBillSearchResponse> {
  const qs = new URLSearchParams()
  qs.set('q', params.q)
  if (params.jurisdiction) qs.set('jurisdiction', params.jurisdiction)
  qs.set('limit', String(params.limit ?? 8))
  return get(`/api/search/semantic?${qs.toString()}`, signal)
}
