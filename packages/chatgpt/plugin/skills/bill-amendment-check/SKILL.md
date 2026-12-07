---
name: bill-amendment-check
description: Check one Arkansas bill's amendments and text changes in StateGov - each amendment with its status, the published versions, and the exact line-by-line redline between two versions. Use when the person asks what an amendment did, whether a bill changed, or what the engrossed or enrolled text says differently.
---

# Bill amendment check

Answer "what did the amendment actually change" for one bill, from the redline, not from a guess.

## Steps

1. Call `get_bill` with the measure number (for example `HB1001`) and the `session_code` if the
   person gave one or a prior tool returned it. Do not guess a session code.
2. List each amendment from `amendments`: number, chamber, filed date, status (filed, adopted,
   rejected, withdrawn), and its PDF link.
3. From `versions`, take the entries with `has_text: true`, ordered by `filed_date`. If fewer than
   two have text, say there is no pair to compare and stop after step 2.
4. Call `get_bill_version_diff` with the older `doc_id` as `from_doc` and the newer as `to_doc`
   (the person may name two versions instead). Order matters: the redline runs from `from_doc` to
   `to_doc`.
5. If `result.pair_order_warning` is set, call it again with the two swapped before you describe
   anything.

## Output

- Bill number, title, status, linked to StateGov when a tool returned the link.
- Amendments with status.
- The compared versions (labels and filed dates) and the `summary` counts: lines added, removed,
  changed.
- What changed, in two to five plain lines, each tied to the changed lines you quote from
  `segments`. Quote the lines; do not paraphrase them as if you had read the whole bill.
- When `result.available` is false, the pair cannot be diffed. Relay the reason plainly. Never
  describe changes you did not receive, and never read an absent diff as "nothing changed".
- A `scope_not_in_tier` refusal on `get_bill_version_diff` means the plan does not include
  redlines. Say so in one line and give the amendment statuses and PDF links from step 2.

## House rules

- Write like a senior Capitol staffer briefing a principal: short, exact, dated. No filler and no hype.
- Cite or decline. Every bill status, date, vote and quote comes from a StateGov tool result. Cite it with a `provenance` entry whose `locator.kind` is "url". Never show a `substrate_path` as a link, and never invent a URL. If you cannot cite a claim, leave it out or say it could not be confirmed.
- Link each bill, hearing and list to StateGov with the `app_url` or `open_in_app` link a tool returned (they start with https://app.stategov.io). Build no StateGov link yourself, except the hearing jump link `https://app.stategov.io/#/hearing/<hearing_id>?t=<seconds>` from a transcript line's `hearing_id` and `start_ms`.
- When a tool or a field answers `{ available: false, reason }`, say what is missing and repeat the reason. Never read it as zero, empty or "no activity".
- Transcript lines carry no speaker name. Never say who said a line, and never guess from voice, role or context. Before any quote, repeat this note: "These lines do not say who is speaking. Speaker names in StateGov come from voice matching unless a person confirmed them, and voice matching can be wrong, so check who is speaking in StateGov before you clip, quote or share a moment."
- A transcript marked provisional (live capture) is not the archive record. Say "provisional" beside every line you take from it.
- A recording with `official: false` is not real Arkansas General Assembly business (a mock legislature, youth program or training). Label it non-official up front.
- If a tool refuses the call (rate limit, scope, sign-in), say which tool and why in one line, then work with what you have. A `scope_not_in_tier` refusal is a plan limit, not a fault; do not retry it.
- Call a tool that changes data (`create_watch_list`, `add_to_watch_list`, `remove_from_watch_list`, `follow_committee`, whip and clip writes) only when the person asked for that exact change.
