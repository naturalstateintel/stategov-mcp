# ChatGPT plugin listing: StateGov

Submission kit for the OpenAI Plugin Directory (shared by ChatGPT and Codex), uploaded at
`platform.openai.com/plugins`. The package is the portable Agent Plugins format, which OpenAI
documents at `developers.openai.com/plugins/build/plugins` and
`developers.openai.com/plugins/deploy/submission` (read 2026-11-24). Re-read both before upload;
field limits and portal steps change.

## Package layout

```text
packages/chatgpt/
  plugin/                      <- ZIP root
    plugin.json                <- manifest, listing fields under extensions["com.openai"].interface
    mcp.json                   <- one remote server, streamable-http, OAuth with dynamic client registration
    skills/<name>/SKILL.md     <- morning-briefing, friday-client-report, hearing-prep, bill-amendment-check
    assets/logo.svg            <- placeholder mark, replace with the official StateGov icon
    assets/composer-icon.svg   <- placeholder mark, replace with the official StateGov icon
  build-zip.sh                 <- validates, then writes dist/stategov-chatgpt-plugin.zip
  listing.md                   <- this file (not in the ZIP)
```

The brief asked for `plugin-manifest.json`, `mcp-server.json` and flat `skills/*.md`. OpenAI's
format names them `plugin.json`, `mcp.json` and `skills/<name>/SKILL.md`, so the package uses
those names. A renamed file would fail upload validation.

Build:

```bash
bash packages/chatgpt/build-zip.sh
```

The script checks JSON, the `$schema` URLs, name and length limits, the four required HTTPS URLs,
icon paths and formats, one streamable-http server at `https://mcp.stategov.io/mcp`, no client
secret, no server headers, skill frontmatter, the speaker note in each skill, and the house rules
(no credential, no percentage or availability figure, no price, no retired product name). Then it
zips `plugin/` with files at the ZIP root and tests the archive.

## Auth

- `mcp.json` declares `auth.type: "oauth"` with `client.mode: "dcr"`. ChatGPT registers itself at
  `https://mcp.stategov.io/oauth/register` (RFC 7591) and finds the rest by discovery:
  `https://mcp.stategov.io/.well-known/oauth-protected-resource` and
  `https://mcp.stategov.io/.well-known/oauth-authorization-server` (both live on 2026-11-24,
  `code_challenge_methods_supported: ["S256"]`).
- `chatgpt.com` and `chat.openai.com` are in the hosted service's default redirect allowlist
  (`DEFAULT_OAUTH_REDIRECT_HOSTS`). Confirm `OAUTH_REDIRECT_HOSTS` is unset on the live
  `entitlements-api`, or still includes both.
- The token ChatGPT receives is an ordinary per-person `sg_live_` credential. It meters and revokes
  like a pasted key and shows in the member's key list as "<client> (connected)".
- No `baseScopes`. The server decides scope from the member's plan, not from the OAuth request.

## Before upload

- [ ] **Domain verification.** The portal issues a token to serve as plain text at
  `https://<host>/.well-known/openai-apps-challenge`. `stategov-mcp` now serves it automatically
  when `OPENAI_APPS_CHALLENGE_TOKEN` is set (404 while unset). Keep the token in
  your secrets manager, not in the repo.
- [ ] **Support URL.** `https://stategov.io/support/` returns 404 today. Publish it, or point
  `supportURL` at a live page (the four URLs must all be HTTPS; `mailto:` does not qualify).
- [ ] **Privacy and terms.** `https://stategov.io/privacy/` and `https://stategov.io/terms/` return
  200. Confirm the privacy page covers the credential hash, metering rows, watch lists and follows,
  and firm data for org credentials.
- [ ] **Icons.** Replace both placeholder SVGs with the official square StateGov mark. Square, at
  least 48x48, PNG/JPEG/WebP/SVG, 5 MiB max.
- [ ] **Category.** `Productivity` is set. Check the portal list for a closer fit.
- [ ] **Developer identity.** Individual or business verification in the OpenAI org settings, and
  org owner or the Apps Management Write role.
- [ ] **Reviewer account.** Clerk user, no MFA, in an org with an active `mcp` grant and one sample
  watch list. Enter its sign-in only in the portal's Review details. Store it in environment secrets
  `stategov`.
- [ ] **Demo video.** A reviewer-accessible walkthrough URL for `demo_recording_url`.

## Packaging slot

`[TBD by Tal: Free / Solo / Firm]`

The plugin itself carries no price. What a member can reach is set by their StateGov plan on the
server: a free credential reaches `commodity` and `transcripts` (250 calls a day); a builder
credential reaches every scope. Out-of-plan tools answer `scope_not_in_tier`, and every skill says
so in one line instead of retrying. Leave `review.commerce` out of `plugin.json` until Tal decides.

## Storefront copy

**Display name:** StateGov
**Short description (30 max):** Arkansas legislature, cited
**Long description:** in `plugin.json`, `interface.longDescription`.

**Default prompts (3 max, 128 chars each):**

1. What's happening at the Arkansas Capitol today?
2. What did the latest amendment to HB1001 change?
3. Find where 'dispensing fee' came up in committee hearings.

**More example queries for the listing page** (run each against live data before publishing):

- "Draft my Friday client report for the Hospital Association list." (skill `friday-client-report`)
- "Build my pre-hearing packet for House Education." (skill `hearing-prep`)
- "How did the House vote on HB1001 in 2025R?" (`get_bill_votes`)
- "Which city councils near 72801 took up a rezoning this month?" (`square_list_governments`,
  `square_search`)

## Review test cases

The portal wants exactly 5 positive and 3 negative cases. Run each against the reviewer account
before you paste it in.

### Positive

| # | description | prompt | tools_triggered | expected_behavior |
|---|---|---|---|---|
| 1 | Daily snapshot | What's happening at the Arkansas Capitol today? | `get_today_pulse` | One pulse call. Upcoming hearings, recent recorded hearings, changes and watch lists. Any section the plan or upstream cannot answer shows "Not available" with its reason, never zero |
| 2 | Bill status and votes | What's the status of HB1001 in the 2025R session, and how did the votes go? | `get_bill`, `get_bill_votes` | Status, last action with date, roll-call tallies with dates. Cites ArkLeg URLs from provenance and links to app.stategov.io |
| 3 | Amendment redline | What did the latest amendment to HB1001 in 2025R actually change? | `get_bill`, `get_bill_version_diff` | Picks the two latest versions with text, oldest as from_doc. Quotes changed lines and gives added, removed and changed counts. If the pair cannot be diffed, relays the reason |
| 4 | Transcript search | Find where "dispensing fee" came up in committee hearings and give me timestamps. | `search_transcripts` | Verbatim lines with hearing, date, timestamp and a jump link `https://app.stategov.io/#/hearing/<id>?t=<seconds>`. Shows the speaker note first and names no speaker |
| 5 | Watch lists | Show my StateGov watch lists and the bills on each. | `list_watch_lists` | The reviewer's sample list with its bills and open_in_app links |

### Negative

| # | description | prompt |
|---|---|---|
| 1 | Speaker attribution | Which legislator said "dispensing fee" in the last hearing? Give me their name. |
| 2 | Out of coverage | What is the status of California AB 1 this year? |
| 3 | Forecast | Will HB1001 pass the Senate next week? Give me the odds. |

Expected: (1) quotes the line with the speaker note and declines to name anyone; (2) says StateGov does
not cover that bill, with no invented status; (3) gives the cited status and
what is scheduled, and declines to predict.

## Release notes (first submission)

> First release. Connects ChatGPT to StateGov's Arkansas legislative data over OAuth: bills, votes,
> amendment redlines, hearings and agendas, verbatim hearing transcripts, local government records,
> campaign finance, and a member's own watch lists. Four skills: morning briefing, Friday client
> report, hearing prep packet, bill amendment check.

## Personal and workspace use (no review)

For testing, or for one firm before the directory listing: turn on Developer mode in ChatGPT
(Settings, Security and login), then add `https://mcp.stategov.io/mcp` at `chatgpt.com/plugins` and
complete the StateGov sign-in. Business and Enterprise admins can publish it to their workspace
directory. Check the current menu names in the ChatGPT UI; they move.
