# Connect StateGov to Grok

StateGov works in Grok as a custom MCP connector: `https://mcp.stategov.io/mcp`, signed in with
OAuth 2.1 (PKCE S256, dynamic client registration). Grok finds the sign-in endpoints by itself
from the server's discovery documents, so there is nothing to paste but the URL.

Grok's menu names below come from xAI's help pages and third-party guides read on 2026-11-24.
They move. Check them in the live UI before you send this to a customer.

## Server facts

| | |
|---|---|
| URL | `https://mcp.stategov.io/mcp` |
| Transport | Streamable HTTP |
| Protected resource metadata | `https://mcp.stategov.io/.well-known/oauth-protected-resource` |
| Authorization server metadata | `https://mcp.stategov.io/.well-known/oauth-authorization-server` |
| Registration | `https://mcp.stategov.io/oauth/register` (RFC 7591) |
| Redirect allowlist | `grok.com` and its subdomains are in the hosted service's default (`DEFAULT_OAUTH_REDIRECT_HOSTS`), https only |
| What Grok receives | An ordinary per-person `sg_live_` credential. No refresh token and no expiry: revoking it in StateGov ends the connection |

Before the first customer connects, confirm `OAUTH_REDIRECT_HOSTS` is unset on the live
`entitlements-api`, or still includes `grok.com`. Then connect once yourself and check the key shows
in your StateGov key list as "<client> (connected)".

## One person on grok.com

1. Go to `grok.com/connectors`.
2. Choose to add a new connector, then **Custom** (some versions label it "Add a custom
   connector").
3. Enter the URL `https://mcp.stategov.io/mcp`. Leave any client ID and secret fields empty;
   StateGov registers Grok itself.
4. Grok opens the StateGov sign-in page. Sign in, pick your firm, and approve.
5. Back in Grok, the StateGov tools are listed. Ask: "What's happening at the Arkansas Capitol
   today?" Grok should call `get_today_pulse`.

Use the URL bare. Do not add `?key=` to it: that is the fallback for clients without OAuth, and it
would put the key in Grok's stored URL.

### What the member gets

The member's StateGov plan decides which tools answer. Tools outside the plan answer
`scope_not_in_tier`, and pulse sections outside it answer `{ available: false, reason }`.
Firm data (change feed, whip counts, clips) comes only when the member picks their firm on the
consent page. Watch lists come only for a signed-in person.

## Grok Business and Enterprise

On team plans, members can use only the connectors an admin has added.

### Admin

1. Sign in at `console.x.ai` and select the team.
2. Open **Grok Business**, then **Connectors**, then **Add Connector**, and choose **Other**
   (custom MCP).
3. Enter `https://mcp.stategov.io/mcp`. Leave client credentials empty.
4. Save. This needs Team Read-Write permission.

### Each member

1. Go to `grok.com/connectors`. StateGov now shows in the list.
2. Choose **Connect** and complete the StateGov sign-in. Each member signs in as themselves, so
   each gets their own credential, their own watch lists, and their own revocation.

### Rollout checklist for a firm

- [ ] Every member who connects has a StateGov account in the firm's Clerk org.
- [ ] The firm's StateGov plan has the scopes they need (`calendars`, `changes`, `amendments`,
  `money`, `firm`). Pricing slot: `[TBD by Tal: Free / Solo / Firm]`.
- [ ] One pilot member connects, runs the five checks below, and revokes and reconnects once.
- [ ] Admin adds the connector for the team.
- [ ] Send members the one-page "Each member" steps above and the example prompts.

### Five checks after connecting

1. "What's happening at the Arkansas Capitol today?" One `get_today_pulse` call. Absent sections
   name their reason.
2. "Status of HB1001 in 2025R." `get_bill`, with an ArkLeg source link and an `app.stategov.io`
   link.
3. "Search committee transcripts for 'dispensing fee'." Verbatim, timestamped lines, the speaker
   note, no speaker name.
4. "Show my watch lists." `list_watch_lists` with `open_in_app` links (needs the `firm` scope and a
   signed-in person).
5. Revoke the credential in StateGov. The next call in Grok is refused.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Grok says the server needs authentication but shows no sign-in | OAuth is off on the server (it is on only in `entitlements` mode with `OAUTH_CLERK_PUBLISHABLE_KEY` set). Check `https://mcp.stategov.io/.well-known/oauth-protected-resource` lists `authorization_servers` |
| Sign-in page refuses the redirect | `OAUTH_REDIRECT_HOSTS` on `entitlements-api` overrides the default and leaves out `grok.com`. Add it back (an entitlements change: Tal's call) |
| A tool answers `scope_not_in_tier` | The member's plan does not include that scope. Not a fault; do not retry |
| A tool answers `rate_limited` | Wait the `retry_after` seconds it gives |
| Connected, then every call fails | The credential was revoked or the subscription lapsed. Reconnect from `grok.com/connectors` |

## Automated Grok bots

For a bot that answers on X or posts a daily snapshot through the xAI API, see
[`bot/README.md`](./bot/README.md). That path uses a dedicated bot credential and xAI's remote MCP
tool, not the grok.com connector.
