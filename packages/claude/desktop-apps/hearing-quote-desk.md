# Hearing quote desk

An installable Claude Desktop artifact for searching Arkansas committee hearing transcripts and
copying verbatim, timestamped lines with a jump link to the moment in the hearing video. It uses
`search_transcripts`, `list_recent_hearings` and `get_hearing_transcript` (all `transcripts`
scope, so a free credential reaches them).

Reference mockup: [`hearing-quote-desk.html`](./hearing-quote-desk.html). In a plain browser it shows
the disabled state and no lines.

## How to build it in Claude Desktop

1. Connect StateGov (`https://mcp.stategov.io/mcp`) and sign in.
2. Run the built-in prompt **Build: Hearing quote desk** (`hearing-quote-desk-app`).
   Argument `topic_or_bill` (optional) opens the app on a search for that phrase.
3. Choose "Install as app".

The built-in prompt in `src/mcp/prompts.ts` is the source of truth. Without a prompt menu, ask
Claude: "Use the StateGov `hearing-quote-desk-app` prompt and build the artifact it describes."

### Extra instructions to paste after the prompt (optional)

```text
Also:
- search_transcripts is a contiguous-phrase match. Under the search box, offer the last 5 phrases searched; do not rewrite the user's phrase.
- On open, call list_recent_hearings once with limit 200 and keep transcript_provisional by hearing_id. Before Copy quote on a hearing whose provisional state is unknown, call get_hearing_transcript for that hearing with max_segments 1 and read transcript_provisional.
- Never show diarization_label. It is a voice-cluster tag, not a person.
- Badge hearings with official: false "Non-official".
- In the transcript view, page with start_segment = page.next_start_segment.
```

## Artifact spec

### Calls

| Action | Call |
|---|---|
| Open | `list_recent_hearings { "limit": 200 }` |
| Search | `search_transcripts { "q": "<exact phrase, 2+ chars>", "limit": 50 }` |
| Open a hearing | `get_hearing_transcript { "hearing_id": "<id>", "start_segment": 0, "max_segments": 100 }` |
| Load more | `get_hearing_transcript { "hearing_id": "<id>", "start_segment": <page.next_start_segment> }` |

### Fields used

- Search hit: `hearing_id`, `hearing_title`, `hearing_date`, `segment_idx`, `start_ms`, `end_ms`,
  `text`, `official`.
- Recent hearing row: `hearing_id`, `title`, `date`, `has_transcript`, `transcript_provisional`
  (when present), `official`.
- Transcript: `result.available`, `title`, `date`, `transcript_provisional`, `provisional` (the note,
  when provisional), `segments[]` (`idx`, `start_ms`, `end_ms`, `text`), `page.next_start_segment`,
  `official`. When `available` is false, show the `reason` and nothing else.

### Jump link

```text
https://app.stategov.io/#/hearing/<encodeURIComponent(hearing_id)>?t=<Math.floor(start_ms / 1000)>
```

Prefer an `open_in_app` link when a tool returns one.

### Speaker rule

This note appears above the results and again in the Copy confirmation. It is `SPEAKER_CAVEAT` from
`src/mcp/member-tools.ts`, verbatim:

> These lines do not say who is speaking. Speaker names in StateGov come from voice matching unless
> a person confirmed them, and voice matching can be wrong, so check who is speaking in StateGov
> before you clip, quote or share a moment.

- No speaker name, no speaker field, no speaker filter, no guess from role or context.
- Show the line exactly as returned. No trimming from the middle, no grammar fixes.

### Copy quote format

```text
"<verbatim line>"
<hearing title>, <date>, [h:mm:ss]
<jump link>
Provisional transcript            <- only when the hearing is provisional
```

### Look

Warm paper `#F4EFE7`, dark `#16110D`, brass `#D9A23C`. Follows the system setting. Tabular numerals
for timestamps. No explainer text.

### Failure

Same codes as the ticker. `rate_limited` shows the wait from `retry_after` on the search button.
`unauthenticated`, `credential_revoked` and `subscription_lapsed` disable the app with the message.
No host bridge: disabled state, no lines.

## Test on a real machine

- [ ] Every excerpt shows the speaker note and no speaker name.
- [ ] Provisional captures are badged, and the badge survives Copy.
- [ ] Jump links open the hearing at the right second.
- [ ] Outside a StateGov-connected host, the disabled state shows and no lines appear.
