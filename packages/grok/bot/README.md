# StateGov Grok bot

`stategov-grok-bot.mjs` takes one question and returns one cited answer from Grok, with StateGov's
MCP server (`https://mcp.stategov.io/mcp`) attached as a remote MCP tool. Grok calls the StateGov
tools on xAI's side and answers under one of four personas in `personas.json`. The script has no
dependencies and needs Node 22 or later.

## Personas

| `--persona` | Name | Tools |
|---|---|---|
| `bill-explainer` | Arkansas Bill Explainer | `search_bills`, `get_bill`, `get_bill_votes`, `get_bill_version_diff`, `resolve_legislator`, `get_legislator_sponsored_bills` |
| `hearing-watch` | Committee Hearing Watch | `resolve_committee`, `list_upcoming_hearings`, `get_hearing_agenda`, `get_committee_agenda_changes`, `get_committee_members`, `list_recent_hearings`, `search_transcripts`, `get_hearing_transcript` |
| `local-square` | Local Government Square Tracker | `square_search`, `square_list_governments`, `square_get_body`, `square_get_meeting`, `square_get_item` |
| `session-pulse` | Session Pulse | `get_today_pulse`, `list_upcoming_hearings`, `get_hearing_agenda`, `list_recent_hearings`, `search_bills`, `get_bill` |

Every persona is read-only. The script refuses to load a persona that lists a tool that changes
data (watch lists, follows, whip, clips) or reads a person's or firm's own records
(`list_watch_lists`, `get_recent_changes`, `what_happened_for_me`, whip and clip reads). Each system
prompt carries the StateGov rules: cite or decline, links only from `app_url` or `open_in_app`
(plus the hearing jump link), absence reported with its reason, provisional and non-official
badges, the verbatim speaker note before any quote, and no predictions or opinions.

## The bot's StateGov credential

Use a dedicated `sg_live_` credential for the bot. Do not use Tal's personal key or any customer's.

**Warning:** never give the bot a credential linked to a customer firm or a person. A public bot
answers anyone on X. A firm-linked credential would let `get_today_pulse` return that firm's change
feed to strangers, even with the firm tools left out of `allowed_tools`.

- Issue it with no tenant and no Clerk person, so the pulse's change feed and watch list sections
  answer `{ available: false, reason }`. The `session-pulse` persona leaves those sections out.
- Plan: `hearing-watch` and `session-pulse` need the `calendars` scope for upcoming hearings, and
  `bill-explainer` needs `amendments` for redlines. On a free credential those tools answer
  `scope_not_in_tier`, and the personas say so in one line. The free credential cap is 250 calls a
  day, and one answer can take several calls. Which plan the bot runs on is Tal's call.
- Store it in your secrets manager as `STATEGOV_MCP_TOKEN`, with the xAI key as `XAI_API_KEY`.
  Changing who can use the MCP is Tal's call, so ask before you issue the credential.

## Run it

Dry run. This validates the persona and the request and prints the exact body, with both secrets
redacted. It makes no network call and needs no secrets:

```bash
node packages/grok/bot/stategov-grok-bot.mjs --dry-run --persona bill-explainer --query "Status of HB1001"
```

Live, with secrets injected by environment secrets (from a directory linked to the `stategov` environment secrets
project):

```bash
node packages/grok/bot/stategov-grok-bot.mjs \
  --persona bill-explainer --query "Status of HB1001 in 2025R"
```

The answer prints on stdout. One status line prints on stderr: persona, length, the MCP calls Grok
made, and a warning when the answer has no `app.stategov.io` link or is over the persona's length.
Use `--json` to print the raw xAI response. Use `--model` or `XAI_MODEL` to pick the model (default
`grok-4.7`; check `docs.x.ai/docs/models` for current ids).

Exit codes: `0` answered, `64` usage or config error, `2` xAI refused the request, `3` no answer
text, `1` anything else.

### Two things to confirm on the first live call

1. **Endpoint.** xAI documents remote MCP on `POST https://api.x.ai/v1/responses` with a tool of
   `type: "mcp"` (`server_url`, `server_label`, `server_description`, `allowed_tools`,
   `authorization`). Chat Completions has no remote MCP tool type, so the script does not use it.
2. **Authorization format.** xAI says `authorization` is "a token that will be set in the
   Authorization header" and does not say whether it adds `Bearer `. StateGov needs
   `Authorization: Bearer sg_live_...`. The script sends the bare token by default. If the answer
   says StateGov refused the sign-in, rerun with `STATEGOV_MCP_AUTH_STYLE=bearer`.

## From script to public bot

The script answers one question. Two jobs turn it into a lead funnel into StateGov.

### Daily briefing post

1. Schedule one run a day on a StateGov host (a Railway cron service, or a systemd timer on a box
   that has the environment secrets CLI):
   `node stategov-grok-bot.mjs --persona session-pulse --query "Post today's Arkansas legislature snapshot."`
2. Hold the output for a human check before it posts, at least through the first weeks of the
   session. Check every link and every date against StateGov.
3. Post it from the StateGov X account through the X API. The X credentials are separate secrets:
   put them in your secrets manager, never in this repo.
4. Skip the post on days the answer has no `app.stategov.io` link or the stderr line shows no MCP
   calls. An answer without a tool call has nothing to cite.

### Public replies

1. Watch mentions of the StateGov X account through the X API (filtered stream or polling,
   whichever the account's API tier allows).
2. Pick the persona by the question: a bill number goes to `bill-explainer`, a committee or "what
   was said" to `hearing-watch`, a city, county or school board to `local-square`, "what's
   happening" to `session-pulse`.
3. Run the script with the mention text as `--query`. Reply with the answer, trimmed to the X
   length limit at a sentence boundary, keeping the StateGov link.
4. Rate-limit per user and per hour, and skip replies to accounts that look automated. Each answer
   spends StateGov MCP calls and xAI tokens.
5. Log the mention id, persona and the stderr line. Never log either token.

### The funnel

Every answer ends with a link into `app.stategov.io` for the bill, hearing or calendar day it
cites. That link is the conversion point: a reader who wants alerts, watch lists, redlines or the
firm change feed signs up there. The offer behind it is `[TBD by Tal: Free / Solo / Firm]`. Do not
put a price or plan claim in a bot reply.

Grok users can also connect StateGov directly; see `../connector-setup.md`.
