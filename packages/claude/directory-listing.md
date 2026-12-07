# Claude Connectors Directory listing: StateGov

Paste-ready copy for `claude.ai/directory/manage`. Every tool and prompt named here exists in
server 3.5.0 (`src/mcp/stateleg-tools.ts`, `src/mcp/pulse-tool.ts`, `src/mcp/prompts.ts`). Work
through `docs/claude-directory-checklist.md` ("Verify before submission") before you submit.

Portal field names and character limits change. Check each field against the live form at upload
time and trim to fit. Do not add an uptime figure, an SLA, a price, or a claim that transcripts
name the speaker.

## Server

| Field | Value |
|---|---|
| Server URL | `https://mcp.stategov.io/mcp` |
| Transport | Streamable HTTP (stateless, POST) |
| Auth | OAuth 2.1 with PKCE S256 and dynamic client registration (RFC 7591). Discovery at `https://mcp.stategov.io/.well-known/oauth-protected-resource` and `https://mcp.stategov.io/.well-known/oauth-authorization-server` |
| Callback to confirm in the allowlist | `https://claude.ai/api/mcp/auth_callback`, `https://claude.com/api/mcp/auth_callback` |

## Listing copy

**App name:** StateGov

**Tagline:** Arkansas legislative intelligence, cited to the source.

**Category:** `[Verify at upload: pick the closest portal category, such as Research or Productivity]`

**Short description**

> Bills, votes, amendment redlines, committee hearings and verbatim hearing transcripts for the
> Arkansas legislature. Every answer cites its source and links into StateGov.

**Long description**

> StateGov connects Claude to the Arkansas legislature as it happens. Ask about a bill and get its
> sponsors, full action history, amendments with their status, and roll-call votes. Ask what an
> amendment changed and get the line-by-line redline between two published versions. See which
> committees meet next and what is on each agenda. Search verbatim, timestamped hearing transcripts
> and jump straight to the moment in the hearing video.
>
> Signed-in members also get their own StateGov watch lists, the change feed for their firm, and a
> one-call daily pulse of hearings, fresh transcripts and what moved. Public local government
> records (city councils, quorum courts, school boards, planning commissions) and Arkansas campaign
> finance filings are included too.
>
> Every result carries a citation to its source record. When StateGov does not have something, the
> tool says so and gives the reason instead of guessing. Transcript lines do not name the speaker:
> StateGov asks you to check who is speaking in the app before you quote or share a moment.
>
> Five built-in prompts: Morning briefing, Friday client report, Hearing prep packet, and two Claude
> Desktop app builders (Capitol status app and Hearing quote desk).

## Example prompts

Each prompt maps to tools that exist today. Check each one against the reviewer account before
submission.

1. **"What's happening at the Capitol today?"**
   Calls `get_today_pulse`: upcoming hearings, recent recorded hearings, changes on the firm watch
   list, and the member's own watch lists.
2. **"What's the status of HB1001 in the 2025 regular session, and how did the votes go?"**
   Calls `get_bill` (`bill_id: "HB1001"`, `session_code: "2025R"`) and `get_bill_votes`.
3. **"What did the latest amendment to HB1001 actually change?"**
   Calls `get_bill` for the `versions` array, then `get_bill_version_diff` with the earlier
   `from_doc` and the later `to_doc`. Needs the `amendments` scope.
4. **"Find where 'dispensing fee' came up in committee hearings and give me the timestamps."**
   Calls `search_transcripts` (`q: "dispensing fee"`). Each hit gives the hearing, date, timestamp and
   verbatim line, with a jump link to `https://app.stategov.io/#/hearing/<id>?t=<seconds>`.
5. **"Build my pre-hearing packet for House Education."**
   Runs the `hearing-prep` prompt: `resolve_committee`, `list_upcoming_hearings`,
   `get_hearing_agenda`, `get_committee_agenda_changes`, `get_committee_members`, `get_bill`,
   `get_bill_version_diff`, `list_recent_hearings`, `search_transcripts`.

## Links

| Field | URL | State on 2026-11-24 |
|---|---|---|
| Documentation | `https://stategov.io/ai/` | Returns 404. Publish the page before submission |
| Privacy policy | `https://stategov.io/privacy/` | Returns 200. Confirm it covers the credential hash, metering rows, watch lists and follows, and firm data for org credentials |
| Terms | `https://stategov.io/terms/` | Returns 200 |
| Support | `ops@naturalstateintel.com` | Confirm someone reads it |
| Icon | `[TBD: square StateGov mark, readable on light and dark]` | Not in this repo |

When the docs page is live, update `service_documentation` and `resource_documentation` in the
server metadata to match (both point at `https://stategov.io` today; see the checklist).

## Packaging slot

`[TBD by Tal: Free / Solo / Firm]`

What the server enforces today, so the listing does not over-promise:

- A **free** credential reaches the `commodity` and `transcripts` scopes, capped at 250 calls a day.
  That covers bills, votes, legislators, committees and rosters, transcript search and full
  transcripts, and local government records.
- A **builder** credential reaches every scope, which adds `calendars` (upcoming hearings and
  agendas), `changes` (firm change feed), `amendments` (version redlines), `money` (campaign
  finance) and `firm` (watch lists, follows, whip counts, clips).
- On a free credential, `get_today_pulse` still answers. The sections outside the plan come back as
  `{ available: false, reason }` and name the scope they need.

## Reviewer test script

Credentials for the reviewer account go in the submission form only. Store them in the environment secrets
`stategov` project. Never put them in this repo or in chat.

The account must be a Clerk user without MFA, in an org with an active `mcp` grant, with one sample
watch list.

1. In claude.ai, open Settings, then Connectors, then add a custom connector with the URL
   `https://mcp.stategov.io/mcp`. Leave the URL bare (no `?key=`).
2. Complete the StateGov sign-in. Pick the reviewer's firm on the consent page and approve.
3. Ask: "What's happening at the Capitol today?" Expect one `get_today_pulse` call. Each section
   either has rows or says "Not available" with a reason. No section shows as zero when it is absent.
4. Ask: "What's the status of HB1001 in 2025R?" Expect `get_bill`. The answer cites an ArkLeg URL
   and links to `https://app.stategov.io/#/bill/...`.
5. Ask: "Search committee transcripts for 'dispensing fee'." Expect `search_transcripts`. The answer
   quotes lines verbatim with timestamps, shows the speaker note, and names no speaker.
6. Ask: "Show my watch lists." Expect `list_watch_lists` with the sample list and an
   `open_in_app` link.
7. Open the prompt menu and run "Morning briefing". Expect four sections: Moved since last check,
   Upcoming hearings, Fresh transcripts and provisional captures, Open questions.
8. Write tools need an explicit ask. Ask: "Add HB1001 to my sample list." Expect one
   `add_to_watch_list` call. Then ask to remove it and expect `remove_from_watch_list`, which is
   annotated destructive.
9. Revoke the connection from the member's key list in StateGov. The next tool call is refused.
