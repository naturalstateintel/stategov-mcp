#!/usr/bin/env node
/**
 * StateGov Grok bot: one question in, one cited answer out.
 *
 * Sends the question to xAI's Responses API with StateGov's MCP server attached
 * as a remote MCP tool, so Grok calls StateGov tools server-side and answers
 * under the chosen persona's rules. Zero dependencies; Node 22 or later.
 *
 *   node stategov-grok-bot.mjs --persona bill-explainer --query "Status of HB1001"
 *   node stategov-grok-bot.mjs --dry-run --persona bill-explainer --query "Status of HB1001"
 *
 * Env (inject with environment secrets; never pass on the command line, never commit):
 *   XAI_API_KEY          xAI API key
 *   STATEGOV_MCP_TOKEN   StateGov sg_live_ credential for this bot (see README: a dedicated,
 *                        read-only bot credential, never one linked to a customer firm)
 *   XAI_MODEL            optional model id, default below
 *   STATEGOV_MCP_AUTH_STYLE  optional, "token" (default) or "bearer". xAI documents
 *                        `authorization` as "a token that will be set in the Authorization
 *                        header" without saying whether it adds "Bearer ". StateGov needs
 *                        `Authorization: Bearer sg_live_...`. If the first live call shows a
 *                        StateGov 401, set this to "bearer" (see README).
 *
 * Endpoint note: xAI documents remote MCP on POST /v1/responses with a tool of
 * type "mcp" (docs.x.ai, Remote MCP Tools). Chat Completions has no remote MCP
 * tool type, so this script uses Responses.
 */
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'

const XAI_URL = 'https://api.x.ai/v1/responses'
const STATEGOV_MCP_URL = 'https://mcp.stategov.io/mcp'
const DEFAULT_MODEL = 'grok-4.7'
const REQUEST_TIMEOUT_MS = 180_000
const MAX_QUERY_CHARS = 2000

/** Every tool on stategov-mcp server 3.7.0 (src/mcp/*-tools.ts, pulse-tool.ts, workflow-tools.ts). */
const KNOWN_TOOLS = new Set([
  'search_bills', 'get_bill', 'get_bill_votes', 'get_bill_version_diff', 'get_bill_statutory_context',
  'resolve_legislator', 'get_legislator_sponsored_bills', 'get_legislator_votes', 'get_legislator_quotes',
  'list_upcoming_hearings', 'get_hearing_agenda', 'list_recent_hearings', 'get_hearing_transcript',
  'search_transcripts', 'get_anomalies', 'resolve_committee', 'get_committee_agenda_changes',
  'get_committee_members', 'get_recent_changes', 'get_hearing_ingestion_shape',
  'search_money_filers', 'get_money_filer', 'list_money_filer_contributions',
  'get_money_filer_reconciliation', 'search_money_donors', 'get_money_donor',
  'get_today_pulse',
  'list_watch_lists', 'create_watch_list', 'add_to_watch_list', 'remove_from_watch_list',
  'follow_committee', 'what_happened_for_me', 'suggest_clip_moments',
  'get_watched_agenda', 'get_watchlist_amendments',
  'whip_list_counts', 'whip_get_count', 'whip_create_count', 'whip_record_position', 'whip_add_note',
  'whip_assign_legislator', 'clip_search_moments', 'clip_member_moments', 'clip_list_my_clips',
  'clip_get', 'clip_create', 'clip_moments_mine', 'clip_moment_verdict', 'clip_moments_settings',
  'clip_list', 'clip_download_url', 'clip_delete', 'clip_publish',
  'alerts_settings_get', 'alerts_settings_update',
  'square_search', 'square_list_governments', 'square_get_body', 'square_get_meeting', 'square_get_item',
])

/** Tools that change data or read a person's or firm's own records. A public bot gets none of them. */
const NOT_FOR_PUBLIC_BOTS = new Set([
  'create_watch_list', 'add_to_watch_list', 'remove_from_watch_list', 'follow_committee',
  'whip_create_count', 'whip_record_position', 'whip_add_note', 'whip_assign_legislator', 'clip_create',
  'list_watch_lists', 'what_happened_for_me', 'get_recent_changes',
  'get_watched_agenda', 'get_watchlist_amendments',
  'whip_list_counts', 'whip_get_count', 'clip_list_my_clips', 'clip_get',
  'clip_search_moments', 'clip_member_moments', 'suggest_clip_moments',
  'clip_moments_mine', 'clip_moment_verdict', 'clip_moments_settings', 'clip_list', 'clip_download_url',
  'clip_delete', 'clip_publish', 'alerts_settings_get', 'alerts_settings_update',
  'get_legislator_quotes',
])

const HELP = `Usage: node stategov-grok-bot.mjs --persona <id> --query "<question>" [--dry-run] [--model <id>] [--json]

  --persona   bill-explainer | hearing-watch | local-square | session-pulse
  --query     the question, ${MAX_QUERY_CHARS} characters max
  --dry-run   validate and print the exact request body, with secrets redacted; no network call
  --model     xAI model id (default: XAI_MODEL or ${DEFAULT_MODEL})
  --json      print the raw xAI response instead of the answer text
  --personas  path to personas.json (default: next to this script)
`

class UsageError extends Error {}

function fail(message, code = 1) {
  process.stderr.write(`stategov-grok-bot: ${message}\n`)
  process.exit(code)
}

async function loadPersonas(path) {
  let doc
  try {
    doc = JSON.parse(await readFile(path, 'utf8'))
  } catch (err) {
    throw new UsageError(`cannot read personas file ${path}: ${err.message}`)
  }
  const list = Array.isArray(doc?.personas) ? doc.personas : []
  const byId = new Map()
  for (const p of list) {
    const where = `persona ${JSON.stringify(p?.id)}`
    if (typeof p?.id !== 'string' || !/^[a-z0-9-]+$/.test(p.id)) throw new UsageError(`${where}: id must be kebab-case`)
    if (typeof p.system !== 'string' || p.system.length < 200) throw new UsageError(`${where}: system prompt missing or too short`)
    if (!p.system.includes('These lines do not say who is speaking.')) throw new UsageError(`${where}: system prompt lacks the speaker note`)
    if (!p.system.includes('https://app.stategov.io')) throw new UsageError(`${where}: system prompt lacks the StateGov link rule`)
    if (!Array.isArray(p.allowed_tools) || p.allowed_tools.length === 0) throw new UsageError(`${where}: allowed_tools must list at least one tool`)
    for (const t of p.allowed_tools) {
      if (!KNOWN_TOOLS.has(t)) throw new UsageError(`${where}: unknown tool ${t}`)
      if (NOT_FOR_PUBLIC_BOTS.has(t)) throw new UsageError(`${where}: ${t} changes data or reads private records; public bots are read-only on public data`)
    }
    byId.set(p.id, p)
  }
  return byId
}

function buildRequest({ persona, query, model, token, authStyle }) {
  return {
    model,
    input: [
      { role: 'system', content: persona.system },
      { role: 'user', content: query },
    ],
    tools: [
      {
        type: 'mcp',
        server_url: STATEGOV_MCP_URL,
        server_label: 'stategov',
        server_description:
          'StateGov: Arkansas legislative and local government records. Every result is { result, provenance }; cite from provenance.',
        allowed_tools: [...persona.allowed_tools],
        authorization: authStyle === 'bearer' && token ? `Bearer ${token}` : token,
      },
    ],
  }
}

function validateRequest(body) {
  const problems = []
  if (typeof body.model !== 'string' || !body.model.trim()) problems.push('model is empty')
  if (!Array.isArray(body.input) || body.input.length !== 2) problems.push('input must be [system, user]')
  if (!body.input?.[1]?.content?.trim()) problems.push('query is empty')
  const tool = body.tools?.[0]
  if (body.tools?.length !== 1 || tool?.type !== 'mcp') problems.push('exactly one mcp tool expected')
  if (tool?.server_url !== STATEGOV_MCP_URL) problems.push(`server_url must be ${STATEGOV_MCP_URL}`)
  if (!tool?.server_label) problems.push('server_label is required')
  if (!Array.isArray(tool?.allowed_tools) || tool.allowed_tools.length === 0) problems.push('allowed_tools must not be empty (empty would allow every tool)')
  if (problems.length) throw new UsageError(`request failed validation: ${problems.join('; ')}`)
}

/** A copy safe to print: the StateGov token never leaves this process. */
function redacted(body, tokenSet) {
  const copy = structuredClone(body)
  const shown = tokenSet ? '<redacted: STATEGOV_MCP_TOKEN>' : '<unset: STATEGOV_MCP_TOKEN>'
  copy.tools[0].authorization = body.tools[0].authorization?.startsWith('Bearer ') ? `Bearer ${shown}` : shown
  return copy
}

function answerText(data) {
  if (typeof data?.output_text === 'string' && data.output_text.trim()) return data.output_text
  const parts = []
  for (const item of Array.isArray(data?.output) ? data.output : []) {
    if (item?.type !== 'message') continue
    for (const c of Array.isArray(item.content) ? item.content : []) {
      if ((c?.type === 'output_text' || c?.type === 'text') && typeof c.text === 'string') parts.push(c.text)
    }
  }
  return parts.join('\n').trim()
}

function toolCalls(data) {
  return (Array.isArray(data?.output) ? data.output : [])
    .filter((i) => typeof i?.type === 'string' && i.type.startsWith('mcp'))
    .map((i) => `${i.type}${i.name ? `:${i.name}` : ''}${i.error ? ` (error)` : ''}`)
}

async function main() {
  let args
  try {
    args = parseArgs({
      options: {
        persona: { type: 'string' },
        query: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        model: { type: 'string' },
        json: { type: 'boolean', default: false },
        personas: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
      strict: true,
    }).values
  } catch (err) {
    throw new UsageError(`${err.message}\n\n${HELP}`)
  }
  if (args.help) {
    process.stdout.write(HELP)
    return
  }

  const personasPath = args.personas ?? new URL('./personas.json', import.meta.url).pathname
  const personas = await loadPersonas(personasPath)
  if (!args.persona) throw new UsageError(`--persona is required (${[...personas.keys()].join(', ')})`)
  const persona = personas.get(args.persona)
  if (!persona) throw new UsageError(`unknown persona ${JSON.stringify(args.persona)} (${[...personas.keys()].join(', ')})`)
  const query = (args.query ?? '').trim()
  if (!query) throw new UsageError('--query is required')
  if (query.length > MAX_QUERY_CHARS) throw new UsageError(`--query is ${query.length} characters, ${MAX_QUERY_CHARS} max`)

  const model = (args.model ?? process.env.XAI_MODEL ?? DEFAULT_MODEL).trim()
  const token = process.env.STATEGOV_MCP_TOKEN?.trim() ?? ''
  const apiKey = process.env.XAI_API_KEY?.trim() ?? ''
  const authStyle = (process.env.STATEGOV_MCP_AUTH_STYLE ?? 'token').trim().toLowerCase()
  if (authStyle !== 'token' && authStyle !== 'bearer') throw new UsageError('STATEGOV_MCP_AUTH_STYLE must be "token" or "bearer"')
  const body = buildRequest({ persona, query, model, token, authStyle })
  validateRequest(body)

  if (args['dry-run']) {
    process.stdout.write(
      JSON.stringify(
        {
          dry_run: true,
          endpoint: `POST ${XAI_URL}`,
          headers: {
            'content-type': 'application/json',
            authorization: apiKey ? 'Bearer <redacted: XAI_API_KEY>' : 'Bearer <unset: XAI_API_KEY>',
          },
          persona: { id: persona.id, name: persona.name, max_reply_chars: persona.max_reply_chars },
          body: redacted(body, Boolean(token)),
        },
        null,
        2,
      ) + '\n',
    )
    return
  }

  if (!apiKey) throw new UsageError('XAI_API_KEY is not set. Run under: node ...')
  if (!token) throw new UsageError('STATEGOV_MCP_TOKEN is not set. Run under: node ...')
  if (!token.startsWith('sg_live_')) throw new UsageError('STATEGOV_MCP_TOKEN is not a StateGov sg_live_ credential')

  const res = await fetch(XAI_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const raw = await res.text()
  let data = null
  try {
    data = JSON.parse(raw)
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    const msg = data?.error?.message ?? data?.error ?? raw.slice(0, 300)
    fail(`xAI answered ${res.status}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`, 2)
  }
  if (args.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n')
    return
  }
  const text = answerText(data)
  if (!text) fail('xAI returned no answer text (use --json to inspect the response)', 3)
  process.stdout.write(text + '\n')
  const calls = toolCalls(data)
  process.stderr.write(`stategov-grok-bot: ${persona.id}, ${text.length} chars, tools: ${calls.length ? calls.join(', ') : 'none'}\n`)
  if (!/https:\/\/app\.stategov\.io\//.test(text)) process.stderr.write('stategov-grok-bot: warning: answer has no app.stategov.io link\n')
  if (persona.max_reply_chars && text.length > persona.max_reply_chars) {
    process.stderr.write(`stategov-grok-bot: warning: answer is over the persona's ${persona.max_reply_chars} characters\n`)
  }
}

main().catch((err) => {
  if (err instanceof UsageError) fail(err.message, 64)
  fail(err?.name === 'TimeoutError' ? `xAI did not answer within ${REQUEST_TIMEOUT_MS / 1000} seconds` : (err?.message ?? String(err)), 1)
})
