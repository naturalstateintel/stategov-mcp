/**
 * Public read client for the stateleg-v2 media-api — the hearings/transcripts
 * pipeline. This is a SEPARATE Railway service from the platform-api
 * (`stateleg-api.ts`); the two use independent ArkLeg identifier schemes and
 * are linked via `platform_scheduled_meeting_id` on media-api responses.
 *
 * Base URL: `STATELEG_MEDIA_API_BASE`, else the local development default.
 */

import { cachedJsonRead, readCacheKey } from './read-cache'

const DEFAULT_BASE = 'http://localhost:3002'

export function mediaBase(): string {
  return process.env.STATELEG_MEDIA_API_BASE?.trim() || DEFAULT_BASE
}

/** Ingest lifecycle of a recorded hearing. `matched`/`reviewed` ⇒ transcript ready. */
export type IngestStatus =
  | 'pending'
  | 'downloading'
  | 'downloaded'
  | 'transcribing'
  | 'matched'
  | 'reviewed'
  | 'failed'
  /** Live-capture text published when SLIQ reported the hearing ended, before the
   *  archive recording landed. See `transcript_provisional`. */
  | 'provisional'

/** How a transcript segment's speaker was attributed. `mixed` = an operator
 *  flagged multiple voices in one diarized clip — no identity is assigned, and
 *  the audio is excluded from voice-profile enrollment so it can't pollute
 *  matching. `speaker_v2` = named automatically by speaker ID v2 at its
 *  high-confidence "auto" tier (D16b): real, but not yet confirmed by a person,
 *  so every surface must mark it as automatic. */
export type SpeakerSource = 'voice_match' | 'evidence' | 'manual' | 'mixed' | 'speaker_v2' | 'unknown'

/** The ONE speaker field the public transcript returns per segment/turn since
 *  D16b (2026-10-19). verified=true: a person confirmed the name. verified=false:
 *  speaker ID v2 named it at its auto tier. null: no publishable name. */
export interface PublicSpeaker {
  name: string
  legislator_id: string | null
  verified: boolean
}

export interface MediaHearingSummary {
  hearing_id: string
  arkleg_hearing_id: string
  /** Foreign key into the platform-api (`platform.ScheduledMeeting.id`). */
  platform_scheduled_meeting_id?: string | null
  /** Deterministic `YYYY-MM-DD-<committee-slug>` shared with the platform
   *  meeting's `arkleg_hearing_slug`. Lets a recording link to its agenda by
   *  this key even when `platform_scheduled_meeting_id` hasn't been resolved
   *  by the substrate yet. Null on rows the ingest never slugged. */
  arkleg_hearing_slug?: string | null
  title: string
  /** ISO date, `YYYY-MM-DD`. */
  date: string
  ingest_status: IngestStatus
  /** Raw video-file length. When the recording is dedup-flagged this includes
   *  the replayed copies — DISPLAY content_duration_ms instead. */
  duration_ms: number
  /** De-duplicated content length; equals duration_ms when not flagged. */
  content_duration_ms?: number | null
  segment_count: number
  has_transcript: boolean
  /** True while the transcript is the live capture's provisional text: live-capture
   *  clock, no video yet, no speaker names. The archive transcript replaces it under
   *  the same hearing_id. Optional only for media-api deployments that predate it. */
  transcript_provisional?: boolean
  /** True once an AI recap has been generated + stored for this hearing. Drives
   *  the forward-only summarize sweep (it skips any hearing already summarized).
   *  Optional only for older media-api deployments that predate the field. */
  has_summary?: boolean
  /** The full AI recap, present ONLY when the list is fetched with
   *  `include_summary: true` (else null/absent even when has_summary is true).
   *  Lets the home render recaps without a per-hearing transcript fetch. Mirrors
   *  HearingTranscript.summary / _model / _generated_at. */
  summary?: string | null
  summary_model?: string | null
  summary_generated_at?: string | null
  /** True once clip-feed moments have been generated + stored for this hearing.
   *  Drives the forward-only moments sweep (mirrors has_summary). Optional only
   *  for older media-api deployments that predate the field. */
  has_moments?: boolean
}

export interface MediaHearingList {
  total: number
  hearings: Array<MediaHearingSummary>
}

export interface TranscriptSegment {
  idx: number
  start_ms: number
  end_ms: number
  text: string
  diarization_label: string
  legislator_id: string | null
  legislator_name: string | null
  /** Non-legislator speaker (witness/agency/public). At most one of
   *  legislator_id / external_speaker_id is set. */
  external_speaker_id?: string | null
  /** Server-resolved display name — legislator OR external speaker. Prefer this
   *  over legislator_name so non-legislator speakers show by name too. */
  speaker_display_name?: string | null
  confidence: number | null
  source_method: SpeakerSource
  /** D16b public attribution, as served by the substrate. `getHearingTranscript`
   *  folds it into the fields above (see `applyPublicSpeaker`), so readers keep
   *  using speaker_display_name / source_method. */
  speaker?: PublicSpeaker | null
  /** Per-word timing captured from AssemblyAI: lets a reader offer word-level
   *  click-to-seek inside a long segment. Absent/null for hearings transcribed
   *  before the substrate began serving it — readers degrade to segment seek. */
  words?: Array<TranscriptWord> | null
}

/** One word with its timing inside a segment (AssemblyAI word list). */
export interface TranscriptWord {
  text: string
  start_ms: number
  end_ms: number
  confidence?: number | null
}

/**
 * Honest display name for a speaker we could NOT identify. The diarization pass
 * still distinguishes distinct voices (label "A", "B", … or "Speaker A", …), so
 * we keep that distinction but frame it truthfully: a bare "A"/"B" reads like a
 * real attribution scheme and undercuts credibility (beta P0 — Ruth). Strips a
 * leading "Speaker" so both label formats render as "Unidentified speaker A".
 */
export function unidentifiedSpeakerLabel(diarizationLabel?: string | null): string {
  const tag = (diarizationLabel ?? '').replace(/^speaker[\s_-]*/i, '').trim()
  return tag ? `Unidentified speaker ${tag}` : 'Unidentified speaker'
}

export interface HearingTranscript {
  hearing_id: string
  arkleg_hearing_id: string
  /** SLIQ PowerBrowserV2 content id — maps to the live feed + agenda chapters. */
  sliq_content_id?: string | null
  platform_scheduled_meeting_id?: string | null
  /** Two-letter state ('AR' | 'MS') — the server returns it; optional only
   *  for older deployments. Scopes the speaker-correction roster. */
  jurisdiction?: string | null
  title: string
  date: string
  video_url: string | null
  audio_url: string | null
  duration_ms: number
  /** De-duplicated content length: when the recording is flagged as doubled this
   * is the loop point so the player can clamp past the repeat. Equals duration_ms
   * otherwise; may be absent on older media-api deployments. */
  content_duration_ms?: number | null
  ingest_status: IngestStatus
  /** See MediaHearingSummary.transcript_provisional. video_url and audio_url are
   *  null while it is true. */
  transcript_provisional?: boolean
  segment_count: number
  segments: Array<TranscriptSegment>
  /** AI recap of the hearing (neutral, ~250-400 words) — null until generated.
   *  Written by the forward-only summarize sweep via the admin endpoint below;
   *  optional only for older media-api deployments that predate the field. */
  summary?: string | null
  /** Model id that produced `summary` (e.g. `claude-sonnet-4-6`). */
  summary_model?: string | null
  /** ISO timestamp when `summary` was generated. */
  summary_generated_at?: string | null
}

export interface TranscriptSearchHit {
  hearing_id: string
  hearing_title: string
  hearing_date: string
  arkleg_hearing_id: string
  platform_scheduled_meeting_id?: string | null
  segment_idx: number
  start_ms: number
  end_ms: number
  text: string
  legislator_id: string | null
  legislator_name: string | null
  confidence: number | null
  source_method: SpeakerSource
}

export interface TranscriptSearchResponse {
  query: string
  total: number
  hits: Array<TranscriptSearchHit>
}

/**
 * Public media-api GETs (hearing list, transcript, search and the other public
 * reads) go through the shared read cache (`read-cache.ts`), keyed on the full
 * URL. The admin reads and every write call `fetch` directly and are never cached.
 */
async function get<T>(path: string, signal?: AbortSignal): Promise<T> {
  const url = `${mediaBase()}${path}`
  return cachedJsonRead<T>('public', readCacheKey('media', url), async (s) => {
    const res = await fetch(url, {
      headers: { accept: 'application/json' },
      signal: s,
      cache: 'no-store',
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(
        `media ${path} → ${res.status}: ${body.slice(0, 200) || res.statusText}`,
      )
    }
    return res
  }, signal)
}

export interface MediaHearingListParams {
  status?: IngestStatus
  /** Two-letter state scope ('ALL' spans states); server defaults to AR when omitted. */
  jurisdiction?: string
  limit?: number
  offset?: number
  /** Include each hearing's full recap inline (summary/_model/_generated_at).
   *  Off by default to keep the list lean; the home opts in so it can render
   *  recaps without a per-hearing transcript fetch. No-op on older media-api
   *  deployments (the fields just stay null). */
  includeSummary?: boolean
}

export function listMediaHearings(
  params: MediaHearingListParams = {},
  signal?: AbortSignal,
): Promise<MediaHearingList> {
  const qs = new URLSearchParams()
  if (params.status) qs.set('status', params.status)
  if (params.jurisdiction) qs.set('jurisdiction', params.jurisdiction)
  if (params.includeSummary) qs.set('include_summary', 'true')
  qs.set('limit', String(params.limit ?? 50))
  qs.set('offset', String(params.offset ?? 0))
  return get(`/api/modules/media/hearings?${qs.toString()}`, signal)
}

/**
 * Fold the D16b public `speaker` field into the legacy attribution fields the
 * readers already understand. Verified names read as 'manual' (confirmed);
 * auto-tier names read as 'speaker_v2' (marked automatic everywhere). A null
 * speaker clears every identity field, so the segment renders as the honest
 * "Unidentified speaker X" — never a guessed name. `legislator_name` is left
 * null on purpose: surfaces that read only it (scoped chat context, search
 * hits) have no automatic-name marker, so they stay unnamed. A segment with no
 * `speaker` key at all (an older substrate deploy) passes through untouched.
 */
export function applyPublicSpeaker<T extends TranscriptSegment>(seg: T): T {
  if (seg.speaker === undefined) return seg
  const sp = seg.speaker
  const name = sp?.name.trim()
  if (!sp || !name) {
    return {
      ...seg,
      speaker: null,
      speaker_display_name: null,
      legislator_id: null,
      external_speaker_id: null,
      legislator_name: null,
      confidence: null,
      source_method: 'unknown',
    }
  }
  return {
    ...seg,
    speaker_display_name: name,
    legislator_id: sp.legislator_id ?? null,
    legislator_name: null,
    confidence: null,
    source_method: sp.verified ? 'manual' : 'speaker_v2',
  }
}

export async function getHearingTranscript(
  hearingId: string,
  signal?: AbortSignal,
): Promise<HearingTranscript> {
  const t = await get<HearingTranscript>(
    `/api/modules/media/hearings/${encodeURIComponent(hearingId)}/transcript`,
    signal,
  )
  if (!Array.isArray(t.segments)) return t
  return { ...t, segments: t.segments.map(applyPublicSpeaker) }
}

/** The transcript endpoint keys on the media UUID; other ids must be resolved. */
const HEARING_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isLikelyMediaHearingUuid(id: string): boolean {
  return HEARING_UUID_RE.test(id.trim())
}

/** Per-page size and a hard page cap for the full-library sweep. The AR+MS
 *  library grows a few hearings a day, so PAGE*MAX_PAGES (2,000) leaves years
 *  of headroom while still bounding a pathological backend that never returns a
 *  short page. */
const SWEEP_PAGE = 100
const SWEEP_MAX_PAGES = 20

/**
 * Sweep the ENTIRE recorded-hearing library for a jurisdiction, paging until a
 * short page (or the page cap). Replaces the old single `limit: 200` fetch that
 * silently truncated once the combined AR+MS library crossed 200 rows — any
 * hearing past row 200 became unresolvable (its detail page lost the video /
 * agenda even when the substrate link was correct).
 */
export async function listAllMediaHearings(
  jurisdiction: string,
  signal?: AbortSignal,
): Promise<Array<MediaHearingSummary>> {
  const all: Array<MediaHearingSummary> = []
  for (let page = 0; page < SWEEP_MAX_PAGES; page++) {
    const res = await listMediaHearings(
      { limit: SWEEP_PAGE, offset: page * SWEEP_PAGE, jurisdiction },
      signal,
    )
    all.push(...res.hearings)
    if (res.hearings.length < SWEEP_PAGE) break
  }
  return all
}

/**
 * Resolve a transcript from ANY hearing identifier a citation or deep-link might
 * carry — the media UUID `hearing_id`, the human `arkleg_hearing_id` slug (e.g.
 * `2026-05-29-boys-state`), the `platform_scheduled_meeting_id`, or the
 * deterministic `arkleg_hearing_slug` shared with the platform meeting. The
 * transcript endpoint only accepts the media UUID, so any other id is resolved
 * through the hearings list first.
 *
 * The `arkleg_hearing_slug` match is what lets a hearing opened by its PLATFORM
 * id recover its recording when the substrate hasn't populated
 * `platform_scheduled_meeting_id` yet: both sides expose the same slug. It's a
 * deterministic shared key, not a fuzzy title/date guess — so it can't attach a
 * recording to the wrong hearing (trust P0).
 */
export async function resolveHearingTranscript(
  idOrSlug: string,
  signal?: AbortSignal,
): Promise<HearingTranscript> {
  if (isLikelyMediaHearingUuid(idOrSlug)) {
    try {
      return await getHearingTranscript(idOrSlug, signal)
    } catch {
      // A UUID that isn't a media hearing_id (e.g. a platform meeting id) —
      // fall through to the list scan.
    }
  }
  // 'ALL' spans jurisdictions — the AR server default would make every MS
  // citation/click-through dead-end (the scan would never see MS rows).
  const hearings = await listAllMediaHearings('ALL', signal)
  const match = hearings.find(
    (h) =>
      h.hearing_id === idOrSlug ||
      h.arkleg_hearing_id === idOrSlug ||
      h.platform_scheduled_meeting_id === idOrSlug ||
      (h.arkleg_hearing_slug != null && h.arkleg_hearing_slug === idOrSlug),
  )
  if (!match) {
    throw new Error(`404: no recorded hearing matches id "${idOrSlug}"`)
  }
  return getHearingTranscript(match.hearing_id, signal)
}

export interface TranscriptSearchParams {
  /** Contiguous-phrase ILIKE substring on segment text (>= 2 chars). */
  q?: string
  /** Voice-attributed segments for this platform legislator UUID. */
  legislatorId?: string
  /** Two-letter state scope ('ALL' spans states); server defaults to AR when omitted. */
  jurisdiction?: string
  limit?: number
}

/**
 * Cross-hearing transcript search. Provide `q`, `legislatorId`, or both.
 * NOTE: older media-api deployments hard-require `q` and 422 on a
 * legislator-only query — callers relying on the speaker filter must stay
 * resilient (fall back) until the substrate change is deployed.
 */
export function searchTranscriptsFiltered(
  params: TranscriptSearchParams,
  signal?: AbortSignal,
): Promise<TranscriptSearchResponse> {
  const qs = new URLSearchParams()
  if (params.q) qs.set('q', params.q)
  if (params.legislatorId) qs.set('legislator_id', params.legislatorId)
  if (params.jurisdiction) qs.set('jurisdiction', params.jurisdiction)
  qs.set('limit', String(params.limit ?? 50))
  return get(`/api/modules/media/transcripts/search?${qs.toString()}`, signal)
}

/** Cross-hearing keyword search. `q` must be at least 2 characters. */
export function searchTranscripts(
  q: string,
  limit = 50,
  signal?: AbortSignal,
): Promise<TranscriptSearchResponse> {
  return searchTranscriptsFiltered({ q, limit }, signal)
}

/** A transcript is renderable once ingest has matched/reviewed it, or while the
 *  live capture's provisional text stands in for the archive transcript. */
export function transcriptReady(status: IngestStatus, provisional?: boolean): boolean {
  return (
    provisional === true || status === 'provisional' || status === 'matched' || status === 'reviewed'
  )
}

// ─── Witness types + client ────────────────────────────────────────────────────

/**
 * A registered witness row captured from the SLIQ clerk agenda child nodes.
 * `start_seconds` is the offset from the recording baseline (NULL when the SLIQ
 * node carries no startTime). `raw_text` is verbatim for auditability.
 */
export interface HearingWitness {
  name: string
  title: string | null
  org: string | null
  start_seconds: number | null
  raw_text: string
}

export interface HearingWitnessesResponse {
  hearing_id: string
  witnesses: Array<HearingWitness>
}

/**
 * Fetch the registered witnesses for a hearing. Returns an empty witnesses array
 * (not a throw) when the endpoint is absent (404) or returns no rows — callers
 * use that to hide the rail (hide-not-fake). Throws only on unexpected network
 * failures so the caller can distinguish transient from permanent absence.
 */
export async function getHearingWitnesses(
  hearingId: string,
  signal?: AbortSignal,
): Promise<HearingWitnessesResponse> {
  const path = `/api/modules/media/hearings/${encodeURIComponent(hearingId)}/witnesses`
  try {
    return await get<HearingWitnessesResponse>(path, signal)
  } catch (err) {
    // Endpoint not yet deployed (404) or hearing has no witnesses row — both map
    // to an empty list. The rail hides itself on empty (hide-not-fake).
    const msg = err instanceof Error ? err.message : ''
    if (/→ 404/.test(msg) || /→ 422/.test(msg)) {
      return { hearing_id: hearingId, witnesses: [] }
    }
    throw err
  }
}

export interface ExternalSpeakerListItem {
  external_speaker_id: string
  display_name: string
  /** 'witness' | 'agency' | 'lobbyist' | 'citizen' | null (untyped). */
  kind?: string | null
}

/** Known non-legislator speakers (witnesses, agency officials…) previously
 *  identified by operators or the voice pipeline — feeds the correction
 *  dialog's search so a created speaker is findable, not re-creatable.
 *  Empty list on 404 (endpoint not deployed yet) — search degrades to
 *  roster-only. */
export async function listExternalSpeakers(
  signal?: AbortSignal,
): Promise<Array<ExternalSpeakerListItem>> {
  try {
    const res = await get<{ speakers: Array<ExternalSpeakerListItem> }>(
      '/api/modules/media/external-speakers',
      signal,
    )
    return res.speakers
  } catch (err) {
    const msg = err instanceof Error ? err.message : ''
    if (/→ 404/.test(msg)) return []
    throw err
  }
}

export interface StoredChapter {
  idx: number
  label: string
  bill: string | null
  offset_seconds: number
  source: string
  model: string | null
  confidence: number | null
}

export interface HearingChaptersResponse {
  hearing_id: string
  chapters: Array<StoredChapter>
}

/**
 * Fetch stored LLM (or SLIQ) topic chapters for a hearing from media-api. Returns
 * an empty array (not a throw) when the endpoint is absent (404) or the hearing has
 * no stored chapters — the caller then falls back to the live SLIQ agenda parse
 * (hide-not-fake). Throws only on unexpected network failure.
 */
export async function getStoredChapters(
  hearingId: string,
  signal?: AbortSignal,
): Promise<HearingChaptersResponse> {
  const path = `/api/modules/media/hearings/${encodeURIComponent(hearingId)}/chapters`
  try {
    return await get<HearingChaptersResponse>(path, signal)
  } catch (err) {
    const msg = err instanceof Error ? err.message : ''
    if (/→ 404/.test(msg) || /→ 422/.test(msg)) {
      return { hearing_id: hearingId, chapters: [] }
    }
    throw err
  }
}

// Interim source-of-record guard (until the substrate carries an explicit
// `official` flag): recognize recordings that are NOT real Arkansas General
// Assembly proceedings — mock legislatures (Boys/Girls State), youth/model
// government programs, trainings, simulations. Their "bills", "members", and
// "votes" must never be presented as real legislation (panel-flagged trust P0).
const NON_OFFICIAL_HEARING_RE =
  /\b(boys state|girls state|mock (?:legislature|trial|session|congress)|model (?:legislature|congress|government|un|united nations)|youth (?:legislature|in government|assembly)|student congress|moot court|legislative simulation)\b/i

/**
 * True when a hearing title looks like a non-official proceeding (mock/training/
 * youth program) rather than a real AR General Assembly committee or floor
 * session. Conservative title heuristic — a real `official` substrate flag
 * should supersede it. Defaults to treating unknown titles as official (false).
 */
export function isLikelyNonOfficialHearing(title: string | null | undefined): boolean {
  return NON_OFFICIAL_HEARING_RE.test(title ?? '')
}

/**
 * True when a committee NAME looks like a non-official body (mock/youth program —
 * e.g. Boys/Girls State) rather than a real AR General Assembly committee. Reuses
 * the hearing heuristic. Used to suppress the roster Members card so a mock body's
 * "members" are never presented as a real committee roster (trust P0).
 */
export function isLikelyNonOfficialCommittee(name: string | null | undefined): boolean {
  return NON_OFFICIAL_HEARING_RE.test(name ?? '')
}

// ─── Admin-token write calls ───────────────────────────────────────────────────

function mediaAdminToken(override?: string): string {
  const t = override ?? process.env.STATELEG_MEDIA_ADMIN_TOKEN
  if (!t) throw new Error('STATELEG_MEDIA_ADMIN_TOKEN not set — speaker corrections need media-api admin auth')
  return t
}
const adminHeaders = (override?: string) => ({ 'content-type': 'application/json', 'X-Admin-Token': mediaAdminToken(override) })

/** A ranked candidate the media-api review attaches to an unmatched label
 *  (voice-match nearest profiles + text-evidence suggestions). Evidence
 *  candidates carry no voice_profile_id and a `source: 'evidence'` + `reasons`
 *  ("Recognized by the chair: …" / "Self-introduced: …"). */
export type MediaReviewCandidate = {
  name: string
  role?: string
  legislator_id?: string | null
  external_speaker_id?: string | null
  speaker_kind?: string
  source?: string
  confidence?: number
  similarity?: number
  reasons?: Array<string>
  /** speaker ID v2 candidates only: 'auto' (would be published) | 'suggest'. */
  tier?: string
}
export type ReviewLabel = {
  item_id: number
  diarization_label: string
  status: string
  candidates: Array<MediaReviewCandidate>
}

export async function getHearingReview(hearingId: string, adminToken?: string): Promise<Array<ReviewLabel>> {
  const res = await fetch(`${mediaBase()}/api/modules/media/admin/hearings/${encodeURIComponent(hearingId)}/review`, {
    headers: { accept: 'application/json', 'X-Admin-Token': mediaAdminToken(adminToken) },
  })
  if (!res.ok) throw new Error(`media-api review ${res.status}`)
  // The media-api returns the hearing review as { speakers: [...pending],
  // resolved_speakers: [...non-pending] } — each row carrying item_id +
  // diarization_label + ranked `candidates` (voice + text-evidence). (It does
  // NOT return a flat `labels` array — reading that is what silently broke every
  // in-transcript correction.) Flatten both into the label list the rig matches
  // a clicked speaker against; carry candidates through for in-app suggestions.
  type RawSpeaker = { item_id: number; diarization_label: string; candidates?: Array<MediaReviewCandidate> }
  const body = (await res.json()) as {
    speakers?: Array<RawSpeaker>
    resolved_speakers?: Array<RawSpeaker>
  }
  const norm = (s: RawSpeaker, status: string): ReviewLabel => ({
    item_id: s.item_id,
    diarization_label: s.diarization_label,
    status,
    candidates: s.candidates ?? [],
  })
  const pending = (body.speakers ?? []).map((s) => norm(s, 'pending'))
  const resolved = (body.resolved_speakers ?? []).map((s) => norm(s, 'resolved'))
  return [...pending, ...resolved]
}

/** Pure: map the review payload to per-(diarization)label EVIDENCE suggestions
 *  for the in-app "who is this?" menu. Evidence-source and speaker ID v2
 *  (`source: 'speaker_v2'`, tier auto|suggest, reason-bearing) candidates only —
 *  voice "nearest profile" guesses are intentionally excluded to keep the group
 *  trustworthy.
 *  Each suggestion matches the menu's Candidate shape: legislatorId set →
 *  legislator correction; null → correct_name path (resolves/creates external). */
export function evidenceSuggestionsByLabel(
  labels: Array<ReviewLabel>,
): Record<string, Array<{ name: string; sublabel: string; legislatorId: string | null }>> {
  const out: Record<string, Array<{ name: string; sublabel: string; legislatorId: string | null }>> = {}
  for (const l of labels) {
    if (l.status !== 'pending') continue
    const evid = l.candidates.filter(
      (c) => (c.source === 'evidence' || c.source === 'speaker_v2') && c.name,
    )
    if (evid.length === 0) continue
    out[l.diarization_label] = evid.map((c) => ({
      name: c.name,
      sublabel: c.reasons?.[0] || c.role || 'Suggested from the transcript',
      legislatorId: c.legislator_id ?? null,
    }))
  }
  return out
}

type SpeakerIdentity = { legislatorId?: string | null; correctName?: string }

/** Tag segments as 'mixed' — multiple voices in one diarized clip (bleed-over
 *  at a segment boundary). The media-api clears any identity on those segments
 *  AND keeps their audio out of voice-profile enrollment, so a bled clip can't
 *  poison a speaker's voiceprint. Queue-item scoped; `getHearingReview` backfills
 *  a row for any label that lacks one, so every visible label has an item_id. */
export async function markSpeakerSegmentsMixed(
  itemId: number, segmentIndices: Array<number>, adminToken?: string,
): Promise<void> {
  const res = await fetch(`${mediaBase()}/api/modules/media/admin/review/${itemId}/mark-segments-mixed`, {
    method: 'POST', headers: adminHeaders(adminToken),
    body: JSON.stringify({ segment_indices: segmentIndices }),
  })
  if (!res.ok) throw new Error(`media-api mark-segments-mixed ${res.status}: ${(await res.text()).slice(0, 200)}`)
}

/** Reassign an already-attributed diarization label (e.g. a voice-matched speaker
 *  with no pending review row) to a new identity. Scoped by (hearing, label);
 *  omit segmentIndices to reassign the whole label, else just those segments.
 *
 *  The media-api re-attributes the segments INSTANTLY (fixing this transcript),
 *  then enrolls the corrected voice into the speaker's profile in the BACKGROUND
 *  — so the voiceprint improves and the worker's periodic re-match sweep trickles
 *  the fix across the backlog. The response returns as soon as the (fast)
 *  re-attribution commits; enrollment never blocks the save. */
export async function reassignSpeakerLabel(
  hearingId: string,
  diarizationLabel: string,
  id: SpeakerIdentity,
  segmentIndices?: Array<number>,
  speakerKind?: string,
  adminToken?: string,
): Promise<void> {
  const res = await fetch(
    `${mediaBase()}/api/modules/media/admin/hearings/${encodeURIComponent(hearingId)}/reassign-label`,
    {
      method: 'POST', headers: adminHeaders(adminToken),
      body: JSON.stringify({
        diarization_label: diarizationLabel,
        legislator_id: id.legislatorId ?? undefined,
        correct_name: id.correctName,
        segment_indices: segmentIndices,
        speaker_kind: speakerKind,
      }),
    },
  )
  if (!res.ok) {
    throw new Error(`media-api reassign-label ${res.status}: ${(await res.text()).slice(0, 200)}`)
  }
}

/** Store (or replace) the AI recap for a hearing via the media-api admin write.
 *  Same admin-token auth as the speaker-correction writes. `model` records which
 *  model produced the text (null when unknown). Throws on any non-OK response so
 *  the caller can log + continue (the summarize sweep tolerates per-hearing
 *  failures). 404 = the media-api doesn't know this hearing id. */
export async function setHearingSummary(
  hearingId: string,
  summaryText: string,
  model?: string,
  adminToken?: string,
): Promise<void> {
  const res = await fetch(
    `${mediaBase()}/api/modules/media/admin/hearings/${encodeURIComponent(hearingId)}/summary`,
    {
      method: 'POST', headers: adminHeaders(adminToken),
      body: JSON.stringify({ summary_text: summaryText, model: model ?? null }),
    },
  )
  if (!res.ok) {
    throw new Error(`media-api set-summary ${res.status}: ${(await res.text()).slice(0, 200)}`)
  }
}

/** Sub-segment split (#29): cut ONE transcript segment at a word boundary and
 *  reassign one half to a different identity — for bleed-over, where a diarized
 *  utterance actually contains two voices (usually at its start or end).
 *
 *  The media-api splits the text at `splitOffset`, interpolates the audio
 *  boundary from the character offset (no word-level timing exists), renumbers
 *  the hearing's segment indices, and rebuilds turns. Because the boundary is
 *  approximate, NEITHER half is enrolled into a voice profile, and any clips
 *  previously enrolled from the original (bled) segment are cleaned up.
 *  `expectedText` makes the write reject (409) if the segment text changed
 *  since the operator loaded it. */
export async function splitTranscriptSegment(
  hearingId: string,
  segmentIdx: number,
  opts: {
    splitOffset: number
    reassign: 'first' | 'second'
    id: SpeakerIdentity
    expectedText?: string
    speakerKind?: string
    adminToken?: string
  },
): Promise<void> {
  const res = await fetch(
    `${mediaBase()}/api/modules/media/admin/hearings/${encodeURIComponent(hearingId)}/segments/${segmentIdx}/split`,
    {
      method: 'POST', headers: adminHeaders(opts.adminToken),
      body: JSON.stringify({
        split_offset: opts.splitOffset,
        reassign: opts.reassign,
        expected_text: opts.expectedText,
        legislator_id: opts.id.legislatorId ?? undefined,
        correct_name: opts.id.correctName,
        speaker_kind: opts.speakerKind,
      }),
    },
  )
  if (!res.ok) {
    throw new Error(`media-api segment split ${res.status}: ${(await res.text()).slice(0, 200)}`)
  }
}

// ---------------------------------------------------------------------------
// Semantic transcript search (substrate pgvector; specs/omni-semantic-search.md)
// ---------------------------------------------------------------------------

export interface SemanticTranscriptHit extends TranscriptSearchHit {
  /** Cosine similarity — comparable only within one response. */
  score: number
}

export interface SemanticTranscriptSearchResponse {
  query: string
  model: string
  hits: Array<SemanticTranscriptHit>
}

/**
 * Meaning-ranked transcript-segment search over the media embedding index.
 * 503 when the embedder (Samson) is unreachable — callers MUST degrade to
 * keyword, never surface an error.
 */
export function searchTranscriptsSemantic(
  params: { q: string; jurisdiction?: string; limit?: number },
  signal?: AbortSignal,
): Promise<SemanticTranscriptSearchResponse> {
  const qs = new URLSearchParams()
  qs.set('q', params.q)
  if (params.jurisdiction) qs.set('jurisdiction', params.jurisdiction)
  qs.set('limit', String(params.limit ?? 8))
  return get(`/api/modules/media/transcripts/search-semantic?${qs.toString()}`, signal)
}

// ---------------------------------------------------------------------------
// Hearing moments — the clip-feed artifact (specs/clip-feed.md)
// ---------------------------------------------------------------------------

/** Why a moment earned its place — relevance signals, never conflict. */
export type MomentKind =
  | 'bill_discussion'
  | 'disposition'
  | 'member_remarks'
  | 'testimony'
  | 'other'

export type MomentDisposition = 'passed' | 'failed' | 'held' | 'no-vote'

/**
 * One stored clip-feed moment. `quote` is VERBATIM transcript text (rebuilt by
 * the generator's deterministic citation gate from the segments in
 * `seg_start_idx..seg_end_idx`); speaker ids are present only when speaker
 * identification cleared the confidence bar — both null means render
 * "Unidentified", never a guessed name.
 */
export interface HearingMoment {
  idx: number
  start_ms: number
  end_ms: number
  seg_start_idx: number
  seg_end_idx: number
  title: string
  kind: MomentKind | string
  bill: string | null
  disposition: MomentDisposition | string | null
  quote: string
  legislator_id: string | null
  legislator_name: string | null
  external_speaker_id: string | null
  speaker_display_name: string | null
  speaker_confidence: number | null
  source_method: SpeakerSource | string
  score: number
  model: string | null
  generated_at: string | null
  /** V1 static 9x16 framing (specs/clip-feed-vertical-crop.md). 'framed' =
   *  render a full-height 9:16 window centered at crop_center_x (0..1 of
   *  source width); anything else (or absent on older deploys) = letterbox
   *  the full frame. The trust bar lives in the substrate's framing pass. */
  framing_status?: 'pending' | 'framed' | 'letterbox' | 'failed' | string
  crop_center_x?: number | null
  framing_confidence?: number | null
}

export interface HearingMomentsResponse {
  hearing_id: string
  moments: Array<HearingMoment>
}

/** A moment with its hearing context inlined (bulk feed read) — `video_url` +
 *  `content_duration_ms` are what a client needs to play the seek-based clip. */
export interface MomentFeedItem extends HearingMoment {
  hearing_id: string
  hearing_title: string | null
  hearing_date: string | null
  platform_scheduled_meeting_id: string | null
  arkleg_hearing_id: string | null
  sliq_content_id: string | null
  video_url: string | null
  duration_ms: number | null
  content_duration_ms: number | null
  jurisdiction: string
}

export interface MomentsFeedResponse {
  total: number
  moments: Array<MomentFeedItem>
}

/**
 * Stored clip-feed moments for one hearing. Empty list (not a throw) when the
 * endpoint is absent (404 body distinguishable from unknown hearing is not
 * needed here) or the hearing has none — callers hide-not-fake.
 */
export async function getHearingMoments(
  hearingId: string,
  signal?: AbortSignal,
): Promise<HearingMomentsResponse> {
  const path = `/api/modules/media/hearings/${encodeURIComponent(hearingId)}/moments`
  try {
    return await get<HearingMomentsResponse>(path, signal)
  } catch (err) {
    const msg = err instanceof Error ? err.message : ''
    if (/→ 404/.test(msg) || /→ 422/.test(msg)) {
      return { hearing_id: hearingId, moments: [] }
    }
    throw err
  }
}

export interface MomentsFeedParams {
  /** ISO date (YYYY-MM-DD): only moments from hearings on/after it. */
  since?: string
  /** Only moments whose verified speaker is this platform legislator. */
  legislatorId?: string
  /** Exact bill token as stored (e.g. 'HB1004'), case-insensitive. */
  bill?: string
  /** Two-letter state scope ('ALL' spans states); server defaults to AR. */
  jurisdiction?: string
  limit?: number
  offset?: number
}

/**
 * Cross-hearing moment feed source, newest hearings first then score. Empty
 * feed (not a throw) when the endpoint is absent (older media-api deploys) —
 * consumers hide the surface (hide-not-fake).
 */
export async function listMomentsFeed(
  params: MomentsFeedParams = {},
  signal?: AbortSignal,
): Promise<MomentsFeedResponse> {
  const qs = new URLSearchParams()
  if (params.since) qs.set('since', params.since)
  if (params.legislatorId) qs.set('legislator_id', params.legislatorId)
  if (params.bill) qs.set('bill', params.bill)
  if (params.jurisdiction) qs.set('jurisdiction', params.jurisdiction)
  qs.set('limit', String(params.limit ?? 50))
  qs.set('offset', String(params.offset ?? 0))
  try {
    return await get<MomentsFeedResponse>(`/api/modules/media/moments?${qs.toString()}`, signal)
  } catch (err) {
    const msg = err instanceof Error ? err.message : ''
    if (/→ 404/.test(msg)) return { total: 0, moments: [] }
    throw err
  }
}

/** A moment hit from semantic search: feed item + best-segment cosine. */
export interface SemanticMomentHit extends MomentFeedItem {
  score: number
}

export interface SemanticMomentSearchResponse {
  query: string
  model: string
  hits: Array<SemanticMomentHit>
}

/**
 * Meaning-ranked clip-feed moments (specs/omni-search-all-surfaces.md). A
 * moment inherits its best matched segment's score; its seg span is the
 * transcript-dedupe anchor. 503 when the embedder is unreachable — callers
 * MUST degrade quietly, never error.
 */
export function searchMomentsSemantic(
  params: { q: string; jurisdiction?: string; limit?: number },
  signal?: AbortSignal,
): Promise<SemanticMomentSearchResponse> {
  const qs = new URLSearchParams()
  qs.set('q', params.q)
  if (params.jurisdiction) qs.set('jurisdiction', params.jurisdiction)
  qs.set('limit', String(params.limit ?? 6))
  return get(`/api/modules/media/moments/search-semantic?${qs.toString()}`, signal)
}

/** One moment in the admin replace-all write (idx is assigned server-side
 *  from start_ms order; `why` is server-side rationale, never user-facing). */
export interface MomentWrite {
  start_ms: number
  end_ms: number
  seg_start_idx: number
  seg_end_idx: number
  title: string
  kind: MomentKind
  bill?: string | null
  disposition?: MomentDisposition | null
  quote: string
  legislator_id?: string | null
  external_speaker_id?: string | null
  speaker_confidence?: number | null
  source_method?: string
  score?: number
  why?: string | null
}

/** Store (REPLACE-ALL) a hearing's clip-feed moment set via the media-api
 *  admin write — same admin-token auth as the other admin writes. A re-run
 *  supersedes the previous set; an empty array clears it. Throws on any non-OK
 *  response so the caller can log + continue (the sweep tolerates per-hearing
 *  failures). */
export async function setHearingMoments(
  hearingId: string,
  moments: Array<MomentWrite>,
  model?: string,
  adminToken?: string,
): Promise<void> {
  const res = await fetch(
    `${mediaBase()}/api/modules/media/admin/hearings/${encodeURIComponent(hearingId)}/moments`,
    {
      method: 'POST', headers: adminHeaders(adminToken),
      body: JSON.stringify({ moments, model: model ?? null }),
    },
  )
  if (!res.ok) {
    throw new Error(`media-api set-moments ${res.status}: ${(await res.text()).slice(0, 200)}`)
  }
}
