/**
 * OAuth 2.1 for MCP clients that cannot send an `Authorization` header we
 * hand them: claude.ai and Claude Desktop custom connectors, and ChatGPT
 * connectors. Spec: mcp-self-serve-connect, MCP authorization (2025-06-18).
 *
 * This server is both the protected resource and the authorization server,
 * so the issuer is this origin. It serves the public surface only:
 *
 *   GET  /.well-known/oauth-authorization-server   RFC 8414 metadata
 *   POST /oauth/register                           RFC 7591 dynamic registration
 *   GET  /oauth/authorize                          consent page (Clerk sign-in)
 *   POST /oauth/authorize                          the page's approve / deny
 *   POST /oauth/token                              code + PKCE -> access token
 *
 * Every decision and every row lives in the entitlements service (`/v1/oauth/*`):
 * client registration, the redirect allowlist, the member's Clerk session, the
 * firm's `mcp` grant, the 5-key cap, codes and PKCE. The access token a client
 * gets is an ordinary per-person `sg_live_` credential, so it authenticates
 * through the same gate as a pasted key, shows up in the member's key list and
 * is revoked the same way. No refresh token and no expiry: revoking is how a
 * connection ends, exactly like a pasted key.
 *
 * Sign-in is Clerk's hosted component on the consent page. The member picks
 * the firm (Clerk org) to connect as; Clerk signs that org into the session
 * token, and the service reads it from the verified token, never from a
 * parameter the client or the page controls.
 *
 * On only in `entitlements` mode, with the service configured and
 * `OAUTH_CLERK_PUBLISHABLE_KEY` set. Off, every route here 404s and the
 * protected-resource document keeps saying "header only".
 */
import { createHash, randomBytes } from 'node:crypto'

import { MCP_CREDENTIAL_HELP_URL } from '../server/mcp-commerce/errors.js'
import {
  POLICY_CACHE_CONTROL,
  aiConnectorsBlockedResponse,
  isAiConnectorsBlocked,
} from '../server/org-ai-policy.js'
import { callEntitlementsService, entitlementsMode, entitlementsServiceConfigured } from './entitlements-gate'

import type { IncomingMessage, ServerResponse } from 'node:http'

export const OAUTH_AUTHORIZATION_SERVER_PATH = '/.well-known/oauth-authorization-server'
const AUTHORIZE_PATH = '/oauth/authorize'
const TOKEN_PATH = '/oauth/token'
const REGISTER_PATH = '/oauth/register'

const MAX_BODY_BYTES = 16_000

type OAuthConfig = { publishableKey: string; frontendApi: string; clerkJsVersion: string }

/** The Clerk frontend API host a publishable key names (`pk_<env>_<base64 host$>`). */
export function clerkFrontendApi(publishableKey: string): string | null {
  const match = /^pk_(test|live)_([A-Za-z0-9+/=_-]+)$/.exec(publishableKey)
  if (!match) return null
  let decoded: string
  try {
    decoded = Buffer.from(match[2], 'base64').toString('utf8')
  } catch {
    return null
  }
  const host = decoded.replace(/\$$/, '')
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : null
}

export function oauthConfig(env: NodeJS.ProcessEnv = process.env): OAuthConfig | null {
  if (entitlementsMode(env) !== 'entitlements' || !entitlementsServiceConfigured(env)) return null
  const publishableKey = env.OAUTH_CLERK_PUBLISHABLE_KEY?.trim() ?? ''
  const frontendApi = clerkFrontendApi(publishableKey)
  if (!frontendApi) return null
  const version = env.OAUTH_CLERK_JS_VERSION?.trim() || '5'
  return {
    publishableKey,
    frontendApi,
    clerkJsVersion: /^[0-9][0-9A-Za-z.-]{0,30}$/.test(version) ? version : '5',
  }
}

export function oauthEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return oauthConfig(env) !== null
}

export function isOAuthPath(pathname: string): boolean {
  const p = pathname.replace(/\/+$/, '')
  return (
    p === OAUTH_AUTHORIZATION_SERVER_PATH ||
    p.startsWith(`${OAUTH_AUTHORIZATION_SERVER_PATH}/`) ||
    p === AUTHORIZE_PATH ||
    p === TOKEN_PATH ||
    p === REGISTER_PATH
  )
}

/** RFC 8414. The issuer is this origin, with no path. */
export function authorizationServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}${AUTHORIZE_PATH}`,
    token_endpoint: `${origin}${TOKEN_PATH}`,
    registration_endpoint: `${origin}${REGISTER_PATH}`,
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    authorization_response_iss_parameter_supported: true,
    service_documentation: MCP_CREDENTIAL_HELP_URL,
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Fixed-window per-IP limiter. In-process only, which is enough to keep one
 *  caller from filling the client table or hammering the token endpoint. */
const windows = new Map<string, { start: number; count: number }>()

function allow(key: string, max: number, windowMs: number): boolean {
  const now = Date.now()
  if (windows.size > 10_000) {
    for (const [k, w] of windows) if (now - w.start > windowMs) windows.delete(k)
  }
  const w = windows.get(key)
  if (!w || now - w.start > windowMs) {
    windows.set(key, { start: now, count: 1 })
    return true
  }
  w.count += 1
  return w.count <= max
}

export function resetOAuthLimitsForTesting(): void {
  windows.clear()
}

export const OAUTH_REGISTER_IP_LIMIT = 5
export const OAUTH_REGISTER_GLOBAL_LIMIT = 30
export const OAUTH_REGISTER_WINDOW_MS = 60 * 60_000

/** Prefer Railway edge X-Real-IP (non-spoofable on railway-hikari), then rightmost XFF, then socket peer. */
function clientIp(req: IncomingMessage): string {
  const realIp = req.headers['x-real-ip']
  const rawReal = Array.isArray(realIp) ? realIp[0] : realIp
  const trimmedReal = rawReal?.split(',')[0]?.trim()
  if (trimmedReal) return trimmedReal
  const forwarded = req.headers['x-forwarded-for']
  const raw = Array.isArray(forwarded) ? forwarded[forwarded.length - 1] : forwarded
  const last = raw?.split(',').pop()?.trim()
  return last || req.socket.remoteAddress || 'unknown'
}

async function readBody(req: IncomingMessage): Promise<string | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
    size += buf.length
    if (size > MAX_BODY_BYTES) return null
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** A JSON object or a form body, as string fields. Null when neither parses. */
async function readParams(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const raw = await readBody(req)
  if (raw === null) return null
  const type = String(req.headers['content-type'] ?? '').toLowerCase()
  if (type.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(raw))
  }
  if (raw.trim() === '') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    pragma: 'no-cache',
    ...extra,
  })
  res.end(JSON.stringify(body))
}

/** SG-59: the org's administrator turned AI connectors off. 403, never cached,
 *  with the stable `code` the consent page and clients switch on. */
function sendAiConnectorsBlocked(res: ServerResponse): void {
  const blocked = aiConnectorsBlockedResponse()
  sendJson(res, blocked.status, blocked.body, { 'cache-control': blocked.headers['cache-control'] })
}

function oauthError(res: ServerResponse, status: number, error: string, description?: string): void {
  sendJson(res, status, description ? { error, error_description: description } : { error })
}

function withParams(uri: string, params: Record<string, string | null | undefined>): string {
  const url = new URL(uri)
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v)
  return url.toString()
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)
}

type ClientInfo = { client_id: string; client_name: string | null; redirect_uris: string[] }

async function lookupClient(clientId: string | null): Promise<ClientInfo | null> {
  if (!clientId || !/^sgc_[A-Za-z0-9]{20,64}$/.test(clientId)) return null
  const answer = await callEntitlementsService('GET', `/v1/oauth/clients/${clientId}`)
  if (!answer || answer.status !== 200) return null
  const body = answer.body as Partial<ClientInfo> | null
  if (!body || !Array.isArray(body.redirect_uris)) return null
  return { client_id: clientId, client_name: body.client_name ?? null, redirect_uris: body.redirect_uris }
}

/** Exact match, except a loopback http URI matches on any port (RFC 8252
 *  7.3), because native clients such as Claude Code pick a free port per
 *  sign-in. Mirrors the service's `redirectRegistered`, which decides again. */
function redirectRegistered(registered: string[], requested: string): boolean {
  if (registered.includes(requested)) return true
  let want: URL
  try {
    want = new URL(requested)
  } catch {
    return false
  }
  if (want.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(want.hostname)) return false
  return registered.some((uri) => {
    try {
      const have = new URL(uri)
      return have.protocol === 'http:' && have.hostname === want.hostname && have.pathname === want.pathname && have.search === want.search
    } catch {
      return false
    }
  })
}

/** The resource a client may ask for: this server's MCP URL. RFC 8707 makes
 *  the parameter optional; when present it must name us. */
function resourceAllowed(resource: string | null, origin: string, resourcePath: string): boolean {
  if (!resource) return true
  const trimmed = resource.replace(/\/+$/, '')
  return trimmed === `${origin}${resourcePath}` || trimmed === origin
}

// ---------------------------------------------------------------------------
// Authorization request
// ---------------------------------------------------------------------------

type AuthorizeRequest = {
  client_id: string
  redirect_uri: string
  code_challenge: string
  code_challenge_method: string
  state: string | null
  resource: string | null
  scope: string | null
}

type Checked =
  | { ok: true; request: AuthorizeRequest; client: ClientInfo }
  /** Not safe to redirect: show the member an error page. */
  | { ok: false; page: string }
  /** Safe to redirect back to the client with an RFC 6749 error. */
  | { ok: false; redirect: string }

async function checkAuthorizeRequest(
  input: Record<string, unknown>,
  origin: string,
  resourcePath: string,
): Promise<Checked> {
  const clientId = str(input.client_id)
  const redirectUri = str(input.redirect_uri)
  const client = await lookupClient(clientId)
  if (!client) return { ok: false, page: 'This app is not registered with StateGov. Start the connection again from your AI app.' }
  // RFC 6749 4.1.2.1: with an unknown redirect URI we must NOT redirect.
  if (!redirectUri || !redirectRegistered(client.redirect_uris, redirectUri)) {
    return { ok: false, page: 'This connection request has a return address StateGov does not recognize.' }
  }
  const state = str(input.state)
  const fail = (error: string, description: string) => ({
    ok: false as const,
    redirect: withParams(redirectUri, { error, error_description: description, state, iss: origin }),
  })
  if (input.response_type !== undefined && input.response_type !== 'code') {
    return fail('unsupported_response_type', 'only response_type=code is supported')
  }
  const challenge = str(input.code_challenge)
  if (!challenge || input.code_challenge_method !== 'S256') {
    return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required')
  }
  const resource = str(input.resource)
  if (!resourceAllowed(resource, origin, resourcePath)) {
    return fail('invalid_target', 'resource must be this MCP server')
  }
  return {
    ok: true,
    client,
    request: {
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      resource,
      scope: str(input.scope),
    },
  }
}

function pageShell(nonce: string, title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; --bg: #f7f7f5; --fg: #1a1a1a; --muted: #5c5c5c; --card: #fff; --line: #e2e2de; --accent: #1f4e79; --err: #a12622; }
  @media (prefers-color-scheme: dark) { :root { --bg: #141414; --fg: #ececec; --muted: #a0a0a0; --card: #1d1d1d; --line: #333; --accent: #7fb0e0; --err: #f08b86; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; }
  main { max-width: 440px; margin: 48px auto; padding: 0 16px; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 24px; }
  h1 { font-size: 20px; margin: 0 0 12px; }
  p { margin: 0 0 12px; color: var(--muted); }
  label { display: block; font-size: 14px; margin: 16px 0 6px; }
  select { width: 100%; padding: 8px; font: inherit; border-radius: 6px; border: 1px solid var(--line); background: var(--card); color: var(--fg); }
  .row { display: flex; gap: 8px; margin-top: 20px; }
  button { flex: 1; padding: 10px; font: inherit; border-radius: 6px; border: 1px solid var(--line); background: var(--card); color: var(--fg); cursor: pointer; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button:disabled { opacity: 0.6; cursor: default; }
  .err { color: var(--err); margin-top: 12px; }
  .small { font-size: 13px; }
  [hidden] { display: none !important; }
</style>
</head>
<body><main>${body}</main></body>
</html>`
}

function errorPage(res: ServerResponse, status: number, message: string): void {
  const nonce = randomBytes(16).toString('base64')
  const html = pageShell(
    nonce,
    'StateGov connection',
    `<div class="card"><h1>Can't connect</h1><p>${escapeHtml(message)}</p></div>`,
  )
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    'x-frame-options': 'DENY',
  })
  res.end(html)
}

function consentPage(res: ServerResponse, config: OAuthConfig, client: ClientInfo, request: AuthorizeRequest): void {
  const nonce = randomBytes(16).toString('base64')
  const clientName = client.client_name ?? 'An AI app'
  const fapi = `https://${config.frontendApi}`
  // `<` is escaped so nothing in the request can close the script element.
  const embedded = JSON.stringify(request).replace(/</g, '\\u003c')
  const body = `<div class="card">
  <h1>Connect ${escapeHtml(clientName)} to StateGov</h1>
  <p>${escapeHtml(clientName)} will be able to read StateGov legislative data as you and keep your own watch lists and follows up to date. You can disconnect it any time from your StateGov dashboard.</p>
  <div id="signin"></div>
  <div id="approve" hidden>
    <p class="small" id="who"></p>
    <div id="account-picker">
      <label for="org">Connect as</label>
      <select id="org"></select>
    </div>
    <div class="row">
      <button type="button" id="deny">Cancel</button>
      <button type="button" class="primary" id="allow">Allow</button>
    </div>
    <p class="small"><a href="#" id="switch">Use a different account</a></p>
  </div>
  <p class="err" id="error" role="alert" hidden></p>
  <a id="upgrade" href="https://app.stategov.io/#/upgrade?stream=pro&amp;from=connect_ai" hidden>Upgrade to Pro</a>
</div>
<script type="application/json" id="request">${embedded}</script>
<script nonce="${nonce}">
(function () {
  var request = JSON.parse(document.getElementById('request').textContent);
  var errorEl = document.getElementById('error');
  function showError(message) { errorEl.textContent = message; errorEl.hidden = false; }
  function busy(on) { document.getElementById('allow').disabled = on; document.getElementById('deny').disabled = on; }
  var messages = {
    not_entitled: 'Your StateGov account needs Pro or Enterprise to connect an AI assistant. Upgrade at app.stategov.io, then try again.',
    credential_limit: 'You already have 5 live AI keys. Revoke one in your StateGov dashboard, then try again.',
    no_org: 'This connection requires an organization. Choose an organization or sign in with an organization account.',
    invalid_session: 'Your sign-in expired. Reload this page and sign in again.',
    not_configured: 'AI connections are not available right now. Try again later.',
    ai_connectors_blocked: 'Your organization administrator has turned off AI connections in StateGov Settings.',
  };
  async function decide(decision) {
    busy(true);
    errorEl.hidden = true;
    document.getElementById('upgrade').hidden = true;
    try {
      var payload = Object.assign({}, request, { decision: decision });
      if (decision === 'approve') {
        var orgId = document.getElementById('org').value;
        await window.Clerk.setActive({ organization: orgId || null });
        payload.session_token = await window.Clerk.session.getToken({ skipCache: true });
      }
      var res = await fetch(${JSON.stringify(AUTHORIZE_PATH)}, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      var answer = await res.json().catch(function () { return {}; });
      if (answer.redirect_to) { window.location.assign(answer.redirect_to); return; }
      document.getElementById('upgrade').hidden = (answer.code || answer.error) !== 'not_entitled';
      showError(messages[answer.code] || messages[answer.error] || answer.error_description || 'Something went wrong. Try again.');
    } catch (e) {
      showError('Something went wrong. Try again.');
    }
    busy(false);
  }
  function renderSignedIn() {
    var clerk = window.Clerk;
    var memberships = (clerk.user.organizationMemberships || []);
    document.getElementById('who').textContent = 'Signed in as ' + (clerk.user.primaryEmailAddress ? clerk.user.primaryEmailAddress.emailAddress : clerk.user.id);
    document.getElementById('account-picker').hidden = memberships.length === 0;
    var select = document.getElementById('org');
    memberships.forEach(function (m) {
      var option = document.createElement('option');
      option.value = m.organization.id;
      option.textContent = m.organization.name;
      if (clerk.organization && clerk.organization.id === m.organization.id) option.selected = true;
      select.appendChild(option);
    });
    var personal = document.createElement('option');
    personal.value = '';
    personal.textContent = 'Personal account';
    select.appendChild(personal);
    document.getElementById('approve').hidden = false;
  }
  window.addEventListener('load', async function () {
    var clerk = window.Clerk;
    if (!clerk) { showError('Sign-in could not load. Check your connection and reload.'); return; }
    try { await clerk.load(); } catch (e) { showError('Sign-in could not load. Reload the page.'); return; }
    document.getElementById('allow').addEventListener('click', function () { decide('approve'); });
    document.getElementById('deny').addEventListener('click', function () { decide('deny'); });
    document.getElementById('switch').addEventListener('click', function (e) {
      e.preventDefault();
      clerk.signOut().then(function () { window.location.reload(); });
    });
    if (clerk.user) { renderSignedIn(); return; }
    clerk.mountSignIn(document.getElementById('signin'), {
      forceRedirectUrl: window.location.href,
      signUpForceRedirectUrl: window.location.href,
    });
    clerk.addListener(function (state) {
      if (state.user && document.getElementById('approve').hidden) {
        clerk.unmountSignIn(document.getElementById('signin'));
        renderSignedIn();
      }
    });
  });
})();
</script>
<script nonce="${nonce}" async crossorigin="anonymous" data-clerk-publishable-key="${escapeHtml(config.publishableKey)}"
  src="${fapi}/npm/@clerk/clerk-js@${escapeHtml(config.clerkJsVersion)}/dist/clerk.browser.js"></script>`
  const html = pageShell(nonce, `Connect ${clientName} to StateGov`, body)
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': [
      `default-src 'none'`,
      `script-src 'nonce-${nonce}' 'strict-dynamic' https:`,
      `connect-src 'self' ${fapi} https://clerk-telemetry.com`,
      `img-src https://img.clerk.com data:`,
      `style-src 'self' 'unsafe-inline'`,
      `font-src https: data:`,
      `frame-src https://challenges.cloudflare.com`,
      `worker-src 'self' blob:`,
      `frame-ancestors 'none'`,
      `base-uri 'none'`,
      `form-action 'self'`,
    ].join('; '),
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  })
  res.end(html)
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export type OAuthRouteContext = {
  /** Public origin of this server, validated (`requestOrigin`). */
  origin: string
  /** The MCP route, e.g. `/mcp`. */
  resourcePath: string
}

/**
 * Answer an OAuth route. Returns false when OAuth is off or the path is not
 * one of ours, so the caller falls through to its own 404.
 */
export async function handleOAuthRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: OAuthRouteContext,
): Promise<boolean> {
  const config = oauthConfig()
  if (!config) return false
  const pathname = url.pathname.replace(/\/+$/, '')
  const method = req.method ?? 'GET'
  const ip = clientIp(req)

  if (pathname === OAUTH_AUTHORIZATION_SERVER_PATH || pathname.startsWith(`${OAUTH_AUTHORIZATION_SERVER_PATH}/`)) {
    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { error: 'method not allowed' }, { allow: 'GET, HEAD' })
      return true
    }
    const body = JSON.stringify(authorizationServerMetadata(ctx.origin))
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(body)),
      'cache-control': 'no-store',
      vary: 'x-forwarded-host, x-forwarded-proto',
    })
    res.end(method === 'HEAD' ? undefined : body)
    return true
  }

  if (pathname === REGISTER_PATH) {
    if (method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' }, { allow: 'POST' })
      return true
    }
    if (
      !allow(`register:${ip}`, OAUTH_REGISTER_IP_LIMIT, OAUTH_REGISTER_WINDOW_MS) ||
      !allow('register:global', OAUTH_REGISTER_GLOBAL_LIMIT, OAUTH_REGISTER_WINDOW_MS)
    ) {
      sendJson(
        res,
        429,
        { error: 'temporarily_unavailable', error_description: 'too many registrations, try again later' },
        { 'retry-after': String(Math.ceil(OAUTH_REGISTER_WINDOW_MS / 1000)) },
      )
      return true
    }
    const params = await readParams(req)
    if (!params) {
      oauthError(res, 400, 'invalid_client_metadata', 'body must be a JSON object')
      return true
    }
    const answer = await callEntitlementsService('POST', '/v1/oauth/clients', {
      client_name: params.client_name,
      redirect_uris: params.redirect_uris,
      token_endpoint_auth_method: params.token_endpoint_auth_method,
    })
    if (!answer) {
      oauthError(res, 503, 'temporarily_unavailable')
      return true
    }
    sendJson(res, answer.status === 201 ? 201 : answer.status >= 500 ? 503 : 400, answer.body)
    return true
  }

  if (pathname === AUTHORIZE_PATH && (method === 'GET' || method === 'HEAD')) {
    const checked = await checkAuthorizeRequest(Object.fromEntries(url.searchParams), ctx.origin, ctx.resourcePath)
    if (!checked.ok) {
      if ('redirect' in checked) {
        res.writeHead(302, { location: checked.redirect, 'cache-control': 'no-store' })
        res.end()
      } else {
        errorPage(res, 400, checked.page)
      }
      return true
    }
    consentPage(res, config, checked.client, checked.request)
    return true
  }

  if (pathname === AUTHORIZE_PATH && method === 'POST') {
    // The page posts JSON from this origin. A browser cannot send that cross
    // site without a preflight, and an Origin from anywhere else is refused.
    const requestOriginHeader = req.headers.origin
    if (requestOriginHeader && requestOriginHeader !== ctx.origin) {
      sendJson(res, 403, { error: 'forbidden' })
      return true
    }
    if (!allow(`authorize:${ip}`, 30, 10 * 60_000)) {
      sendJson(res, 429, { error: 'temporarily_unavailable' })
      return true
    }
    const params = await readParams(req)
    if (!params) {
      sendJson(res, 400, { error: 'invalid_request' })
      return true
    }
    const checked = await checkAuthorizeRequest(params, ctx.origin, ctx.resourcePath)
    if (!checked.ok) {
      if ('redirect' in checked) sendJson(res, 200, { redirect_to: checked.redirect })
      else sendJson(res, 400, { error: 'invalid_request', error_description: checked.page })
      return true
    }
    const { request } = checked
    if (params.decision !== 'approve') {
      sendJson(res, 200, {
        redirect_to: withParams(request.redirect_uri, {
          error: 'access_denied',
          error_description: 'the member declined',
          state: request.state,
          iss: ctx.origin,
        }),
      })
      return true
    }
    const answer = await callEntitlementsService('POST', '/v1/oauth/codes', {
      session_token: params.session_token,
      client_id: request.client_id,
      redirect_uri: request.redirect_uri,
      code_challenge: request.code_challenge,
      code_challenge_method: request.code_challenge_method,
      resource: request.resource,
      scope: request.scope,
    })
    if (!answer) {
      sendJson(res, 503, { error: 'not_configured' })
      return true
    }
    const body = (answer.body ?? {}) as { code?: unknown; error?: unknown; error_description?: unknown }
    // SG-59: checked before the success branch, because a blocked answer also
    // carries a string `code` (`ai_connectors_blocked`), never an auth code.
    if (isAiConnectorsBlocked(answer.body)) {
      sendAiConnectorsBlocked(res)
      return true
    }
    if (answer.status === 200 && typeof body.code === 'string') {
      sendJson(res, 200, {
        redirect_to: withParams(request.redirect_uri, { code: body.code, state: request.state, iss: ctx.origin }),
      })
      return true
    }
    sendJson(res, answer.status >= 500 ? 503 : answer.status, {
      error: typeof body.error === 'string' ? body.error : 'server_error',
      ...(typeof body.error_description === 'string' ? { error_description: body.error_description } : {}),
    })
    return true
  }

  if (pathname === AUTHORIZE_PATH) {
    sendJson(res, 405, { error: 'method not allowed' }, { allow: 'GET, POST' })
    return true
  }

  if (pathname === TOKEN_PATH) {
    if (method !== 'POST') {
      sendJson(res, 405, { error: 'method not allowed' }, { allow: 'POST' })
      return true
    }
    if (!allow(`token:${ip}`, 60, 10 * 60_000)) {
      oauthError(res, 429, 'temporarily_unavailable', 'too many requests, try again later')
      return true
    }
    const params = await readParams(req)
    if (!params) {
      oauthError(res, 400, 'invalid_request', 'body must be form-encoded or JSON')
      return true
    }
    let clientId = str(params.client_id)
    let clientSecret = str(params.client_secret)
    const basic = /^Basic\s+(.+)$/i.exec(String(req.headers.authorization ?? ''))
    if (basic) {
      const decoded = Buffer.from(basic[1], 'base64').toString('utf8')
      const split = decoded.indexOf(':')
      if (split > 0) {
        clientId = decodeURIComponent(decoded.slice(0, split))
        clientSecret = decodeURIComponent(decoded.slice(split + 1))
      }
    }
    if (params.grant_type !== 'authorization_code') {
      oauthError(res, 400, 'unsupported_grant_type', 'only authorization_code is supported')
      return true
    }
    const answer = await callEntitlementsService('POST', '/v1/oauth/token', {
      client_id: clientId,
      client_secret: clientSecret,
      code: params.code,
      redirect_uri: params.redirect_uri,
      code_verifier: params.code_verifier,
      resource: params.resource,
    })
    if (!answer) {
      oauthError(res, 503, 'temporarily_unavailable')
      return true
    }
    if (answer.status === 200) {
      sendJson(res, 200, answer.body)
      return true
    }
    // SG-59: an org whose administrator turned AI connectors off is refused
    // with 403, kept as 403 (not collapsed to 400) so a client can tell
    // "your org said no" from "your request was malformed".
    if (isAiConnectorsBlocked(answer.body)) {
      sendAiConnectorsBlocked(res)
      return true
    }
    if (answer.status === 403) {
      sendJson(res, 403, answer.body, { 'cache-control': POLICY_CACHE_CONTROL })
      return true
    }
    const status = answer.status === 401 ? 401 : answer.status >= 500 ? 503 : 400
    sendJson(res, status, answer.body, status === 401 && basic ? { 'www-authenticate': 'Basic realm="stategov"' } : {})
    return true
  }

  return false
}

/** Test helper: the S256 challenge for a verifier. */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url')
}
