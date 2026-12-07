/**
 * The legacy credential store, as this MCP reads it in `legacy` and `shadow`
 * mode: the mcp_* tables in Postgres, plus the two legacy-app tables the
 * MCP touches (`tenants` for tests, `watchlists` for list names).
 *
 * The mcp_* definitions are the same as the external entitlements service
 * `src/db/schema.ts`, which lifted them from stategov-app. `tenants` and
 * `watchlists` declare only the columns this code reads; the live tables carry
 * more. This process never migrates the live database. The SQL under
 * `test/migrations/` exists only to build the in-memory test database.
 *
 * Delete this file, `client.ts` and `src/server/mcp-commerce/` once
 * Postgres is retired; `entitlements` mode needs none of them.
 */
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { sql } from 'drizzle-orm'

const tstz = (name: string) => timestamp(name, { withTimezone: true })

// Legacy-app firm table (Postgres). Subset of columns; read-only here.
export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  clerkOrgId: text('clerk_org_id'),
  clerkUserId: text('clerk_user_id'),
  slug: text('slug').notNull(),
  name: text('name').notNull(),
})

// Legacy-app watch lists (Postgres). Subset of columns; read-only here.
export const watchlists = pgTable('watchlists', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  tenantId: uuid('tenant_id').notNull(),
  name: text('name').notNull(),
})

// ---------------------------------------------------------------------------
// mcp_subscriptions — the durable subscriber mirror for the stateleg-mcp
// commercial layer (Epic 1, AD-2/AD-3).
//
// A subscriber is a STANDALONE entity keyed on the Stripe customer id: no Clerk
// org, no Clerk user and no `tenants` row is required to hold a subscription or
// issue a credential. `tenantId` is a nullable convenience link and nothing may
// require it to be set. `stripeCustomerId` is nullable-but-unique because Epic 1
// ships before Stripe and interim credentials are hand-issued (multiple NULLs
// are fine under UNIQUE).
//
// `tier` and `status` are text, not enums — the tier taxonomy is enforced in
// code by later stories and stays addable without a migration.
// ---------------------------------------------------------------------------

export const mcpSubscriptions = pgTable(
  'mcp_subscriptions',
  {
    // Callers normally supply the UUID, but a DB-side default is kept as a
    // safety net: the metering/issuance writes happen after work has already
    // been done, so an omitted id must never turn a served call into a
    // not-null violation.
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    // Nullable until Stripe exists; unique so one customer maps to one row.
    stripeCustomerId: text('stripe_customer_id'),
    stripeSubscriptionId: text('stripe_subscription_id'),
    // 'free' | 'builder' — the two tiers gated server-side (AD-7), and since
    // story 2.2 ALSO enforced by `mcp_subscriptions_tier_ck` below: the webhook
    // writer derives this from a Stripe price id, so a mapping bug must fail
    // the write rather than mint a tier the scope gate then silently denies.
    tier: text('tier').notNull().default('free'),
    // The EMAIL ALERTS product (rescope D15, $79/mo), independent of `tier`.
    //
    // A separate column rather than a third tier value because the ladder sells
    // two products that compose: All Access ($149) is email AND builder, and an
    // enum would need a fourth member that every scope test had to remember.
    // With two columns the bundle is just a price id in both allowlists.
    //
    // NOT the same thing as the `email` column below, which is the customer's
    // ADDRESS. This is whether they pay for alerts. Defaults false so a row
    // created before this column existed, or by a writer that could not resolve
    // the entitlement, never grants a paid product by inference. Same posture as
    // `tier` defaulting to 'free'.
    emailEntitled: boolean('email_entitled').notNull().default(false),
    // A Stripe subscription status, constrained to the closed Stripe set by
    // `mcp_subscriptions_status_ck` (story 2.2). Only 'active' and 'trialing'
    // SERVE traffic — see `MCP_SERVING_STATUSES` in mcp-commerce/authenticate.
    status: text('status').notNull().default('active'),
    // NULLABLE and required by nothing (AD-2). A credential never needs a
    // tenant, so the link is ON DELETE SET NULL: deleting a tenant must never
    // be blocked by, or cascade into, a standalone subscription.
    // No FK: see the module header. An opaque firm reference.
    tenantId: uuid('tenant_id'),
    email: text('email'),
    currentPeriodEnd: tstz('current_period_end'),
    // The `created` timestamp of the newest Stripe event already applied to
    // this row (story 2.2). Stripe does NOT guarantee delivery order, so this
    // is the ordering key that stops a late `updated` event from resurrecting a
    // subscription the `deleted` event already canceled. NULL means "no event
    // has ever touched this row" (hand-issued), and any event may apply.
    lastStripeEventAt: tstz('last_stripe_event_at'),
    // Same safety-net argument as `id`: these writes happen after the work is
    // already done, so an omitted timestamp must not turn a served call into a
    // not-null violation. Callers still normally supply both.
    createdAt: tstz('created_at')
      .notNull()
      .default(sql`now()`),
    // `$onUpdate` matches every other mutable table in this file. Without it a
    // Stripe webhook that flips `tier`/`status` leaves `updated_at` frozen at
    // row creation, and anything reconciling by recency reads a stale row.
    updatedAt: tstz('updated_at')
      .notNull()
      .default(sql`now()`)
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex('mcp_subscriptions_stripe_customer_uq').on(t.stripeCustomerId),
    uniqueIndex('mcp_subscriptions_stripe_subscription_uq').on(
      t.stripeSubscriptionId,
    ),
    // AD-2's ERD makes the tenant link at most one-to-one. Partial so the many
    // standalone (tenant-less) subscriptions don't collide on NULL.
    uniqueIndex('mcp_subscriptions_tenant_uq')
      .on(t.tenantId)
      .where(sql`tenant_id IS NOT NULL`),
    // A subscription must always carry at least one attributable handle,
    // otherwise a row is unattributable and unbillable. Whitespace-only and
    // empty strings are NOT handles — without the btrim/nullif the check is
    // trivially satisfiable by `email = ''`. A `tenant_id` IS a handle: a
    // tenant row carries a name and a Clerk org, so an operator provisioning a
    // subscription for an existing tenant must not be forced to invent an
    // email. (The link stays optional in the other direction — AD-2.)
    check(
      'mcp_subscriptions_identity_ck',
      sql`nullif(btrim(stripe_customer_id), '') IS NOT NULL
        OR nullif(btrim(email), '') IS NOT NULL
        OR tenant_id IS NOT NULL`,
    ),
    // An empty string is not NULL: it would occupy the global unique slot, so
    // the SECOND hand-issued row that leaves the field blank-instead-of-null
    // fails with a unique violation on a column nobody set. Blank means NULL.
    check(
      'mcp_subscriptions_stripe_ids_ck',
      sql`(stripe_customer_id IS NULL OR btrim(stripe_customer_id) <> '')
        AND (stripe_subscription_id IS NULL OR btrim(stripe_subscription_id) <> '')`,
    ),
    // NOTE — DELIBERATE DIVERGENCE from `drizzle/0023_subscription_lifecycle.sql`:
    // both checks below are declared plainly here but added `NOT VALID` in the
    // migration. This file states INTENT (what the column may hold); the
    // migration has to also survive being applied to a live table in Railway's
    // preDeploy, where a validating scan over pre-existing free-text rows would
    // roll back the deploy. Both forms enforce every new write identically.
    // Story 2.2. The webhook writer maps a Stripe PRICE id to a tier; an
    // unmapped price yields 'free' by design. This check exists so a THIRD
    // value can never land: `scopesForTier` fails closed on an unknown tier, so
    // a typo'd tier would lock a paying customer out of everything with no
    // error anywhere. Better to refuse the write.
    check('mcp_subscriptions_tier_ck', sql`tier IN ('free','builder')`),
    // Story 2.2. The closed Stripe subscription-status set. The webhook writer
    // normalizes anything outside it to 'past_due' (non-serving) BEFORE the
    // write, so this constraint should never fire — it is the backstop that
    // makes "only 'active'/'trialing' serve" a decidable statement rather than
    // a hope about what strings the column holds.
    check(
      'mcp_subscriptions_status_ck',
      sql`status IN ('active','trialing','past_due','canceled','unpaid','incomplete','incomplete_expired','paused')`,
    ),
  ],
)

// ---------------------------------------------------------------------------
// mcp_stripe_events — durable webhook idempotency ledger (story 2.2).
//
// Stripe redelivers an event on any non-2xx and can redeliver on a timeout even
// when the handler succeeded, so "did I already apply this?" has to survive a
// process restart. An in-memory Set would forget it on every deploy. The PK IS
// the dedupe: a second delivery of the same `event_id` conflicts and becomes a
// recorded no-op.
//
// EVERY verified event is recorded, including the ones the mirror ignores
// (`invoice.paid`, `checkout.session.completed`, …). The ledger is then also
// the answer to "did Stripe ever send us X?" during an incident, which a table
// holding only the events we acted on could not answer.
//
// `subscription_id` is nullable and ON DELETE SET NULL: this is an audit trail,
// so the ledger row must OUTLIVE the subscription it referenced. NO ACTION
// would instead make the subscription undeletable, which preserves nothing and
// blocks cleanup.
// ---------------------------------------------------------------------------

export const mcpStripeEvents = pgTable('mcp_stripe_events', {
  /** The Stripe `event.id` (`evt_…`). Not a uuid — it is Stripe's identifier,
   *  and re-keying it would defeat the whole point of the table. */
  eventId: text('event_id').primaryKey(),
  type: text('type').notNull(),
  subscriptionId: uuid('subscription_id').references(() => mcpSubscriptions.id, {
    onDelete: 'set null',
  }),
  receivedAt: tstz('received_at')
    .notNull()
    .default(sql`now()`),
})

// ---------------------------------------------------------------------------
// mcp_credentials — hash-only credential store (AD-13).
//
// A credential is shown ONCE at issuance and stored as a SHA-256 hash plus a
// short non-secret prefix used to identify it in listings and logs. There is
// deliberately NO column that can hold a plaintext credential. `revokedAt`
// makes revocation immediate without deleting the row (usage rows keep their FK
// and the audit trail survives).
// ---------------------------------------------------------------------------

export const mcpCredentials = pgTable(
  'mcp_credentials',
  {
    // Callers normally supply the UUID; the DB default is a safety net (see
    // mcp_subscriptions.id).
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    // NO ACTION on delete is DELIBERATE here and on mcp_usage: credential and
    // usage rows are the audit trail, so they must not silently vanish when a
    // subscription row is removed. Revoke (set `revokedAt`) instead of
    // deleting. (mcp_rate_windows is the exception — ephemeral counters, see
    // that table.)
    subscriptionId: uuid('subscription_id')
      .notNull()
      .references(() => mcpSubscriptions.id),
    // SHA-256 hex of the bearer token. The only thing we ever store.
    tokenHash: text('token_hash').notNull(),
    // Short non-secret leading fragment (e.g. 'sg_live_ab12') — logs carry this
    // and never the full token.
    tokenPrefix: text('token_prefix').notNull(),
    label: text('label'),
    createdAt: tstz('created_at')
      .notNull()
      .default(sql`now()`),
    lastUsedAt: tstz('last_used_at'),
    revokedAt: tstz('revoked_at'),
  },
  (t) => [
    uniqueIndex('mcp_credentials_token_hash_uq').on(t.tokenHash),
    // `token_hash` is the auth lookup key, so its shape is enforced in the
    // database, not just in the hashing helper: an empty or truncated hash
    // would occupy the unique slot and match whatever a broken caller hashes.
    check('mcp_credentials_token_hash_ck', sql`token_hash ~ '^[0-9a-f]{64}$'`),
    // Non-blank AND BOUNDED. The length bound is the real guard: `token_prefix`
    // is the one column the design promises is safe to put in logs, so nothing
    // may write a whole plaintext token into it. A column-NAME check cannot
    // catch that; a width the secret cannot fit in can.
    check(
      'mcp_credentials_token_prefix_ck',
      sql`btrim(token_prefix) <> '' AND length(token_prefix) <= 16`,
    ),
    index('mcp_credentials_token_prefix_idx').on(t.tokenPrefix),
    // Listing/revoking every credential of a subscriber is the hot lookup.
    index('mcp_credentials_subscription_idx').on(t.subscriptionId),
    // Redundant on its own (id is already the PK), but it gives mcp_usage a
    // composite FK target so a usage row's subscription_id cannot disagree with
    // its credential's owner. A table-level UNIQUE *constraint*, not a unique
    // index: drizzle emits constraints inline in CREATE TABLE but indexes after
    // the ALTER TABLE ... ADD FOREIGN KEY, and Postgres needs the target key to
    // already exist when the FK is added.
    unique('mcp_credentials_id_subscription_uq').on(t.id, t.subscriptionId),
  ],
)

// ---------------------------------------------------------------------------
// mcp_credential_claims — the single-use bridge from a paid Stripe checkout
// session to a credential the buyer can actually hold (story 2.2).
//
// WHY THIS TABLE EXISTS AT ALL. AD-13 says a credential is shown ONCE and
// stored only as a hash, and the webhook is the only thing that learns a
// checkout succeeded — but the webhook talks to Stripe, not to the buyer. A
// token it minted would have to be either discarded (nobody ever sees it) or
// stored in plaintext (AD-13 broken). So the webhook durably provisions the
// ENTITLEMENT — the `mcp_subscriptions` row plus one row here — and the buyer's
// first load of `/checkout-complete` REDEEMS it, minting the credential at that
// moment and returning the plaintext in that one response.
//
// The PK is Stripe's `cs_…` checkout session id, which is what makes the whole
// thing idempotent without a second mechanism: a redelivered
// `checkout.session.completed` conflicts on the PK and inserts nothing, and a
// second claim of the same session finds `claimed_at` already set. That id is
// also the ONLY authorization the claim endpoint has (it is high-entropy and
// reaches only the buyer's browser), which is deliberate — AD-2 forbids
// requiring a Clerk account to buy.
//
// There is NO column here that could hold a token, by the same rule that shapes
// `mcp_credentials`: what is stored is the FK to the credential that was minted,
// never the secret itself.
//
// FKs are NO ACTION (drizzle's default) on both sides, matching `mcp_credentials`
// — this is a payment record, so it must not silently vanish when a subscription
// or credential row is removed.
// ---------------------------------------------------------------------------

export const mcpCredentialClaims = pgTable(
  'mcp_credential_claims',
  {
    /** Stripe's `cs_…` id. Not a uuid, for the same reason `mcp_stripe_events`
     *  keys on `evt_…`: re-keying it would throw away the idempotency. */
    stripeCheckoutSessionId: text('stripe_checkout_session_id').primaryKey(),
    subscriptionId: uuid('subscription_id')
      .notNull()
      .references(() => mcpSubscriptions.id),
    createdAt: tstz('created_at')
      .notNull()
      .default(sql`now()`),
    /** When the claim was redeemed. NULL = unclaimed and still redeemable
     *  (inside the window). Set in the same guarded UPDATE as `credentialId`. */
    claimedAt: tstz('claimed_at'),
    credentialId: uuid('credential_id').references(() => mcpCredentials.id),
  },
  (t) => [
    // "Every claim this subscriber has ever redeemed" is the support lookup,
    // and the FK gives it no index of its own in Postgres.
    index('mcp_credential_claims_subscription_idx').on(t.subscriptionId),
    // Blank is not an id. Without this a `''` PK is insertable exactly once and
    // then collides with every later blank, which reads as "already claimed"
    // for an unrelated buyer.
    check(
      'mcp_credential_claims_session_id_ck',
      sql`btrim(stripe_checkout_session_id) <> ''`,
    ),
    // The pair moves together or not at all, so "claimed" is decidable from
    // either column. A half-set row (claimed with no credential, or a
    // credential with no timestamp) would make the redemption guard's
    // `claimed_at IS NULL` predicate lie in one direction or the other.
    check(
      'mcp_credential_claims_claimed_pair_ck',
      sql`(claimed_at IS NULL) = (credential_id IS NULL)`,
    ),
  ],
)

// ---------------------------------------------------------------------------
// mcp_usage — one row per MCP call, no write-time aggregation (AD-20).
//
// Metering is attempted unconditionally (AD-8): rejected calls are recorded
// too, with the closed-set `errorCode`, so a rejection is normally visible in
// usage. The write is best-effort, not an audit guarantee — `recordMcpUsage`
// swallows a failed insert rather than turning a served answer into a 500, so
// a DB outage can lose rows. Aggregates are computed at read time from these.
// ---------------------------------------------------------------------------

export const mcpUsage = pgTable(
  'mcp_usage',
  {
    // Callers normally supply the UUID; the DB default is a safety net. The
    // metering insert happens AFTER the tool has already executed, so an
    // omitted id must not turn a served call into a not-null violation.
    id: uuid('id')
      .primaryKey()
      .default(sql`gen_random_uuid()`),
    credentialId: uuid('credential_id').notNull(),
    // Denormalized so usage rolls up per subscriber without a join.
    subscriptionId: uuid('subscription_id').notNull(),
    tool: text('tool').notNull(),
    // The tool's declared scope (AD-6/AD-7) — text, taxonomy enforced in code.
    scope: text('scope').notNull(),
    // 'ok' | 'rejected'
    outcome: text('outcome').notNull(),
    // Closed error-code set (AD-15); null on success.
    errorCode: text('error_code'),
    createdAt: tstz('created_at')
      .notNull()
      .default(sql`now()`),
  },
  (t) => [
    index('mcp_usage_credential_created_idx').on(t.credentialId, t.createdAt),
    index('mcp_usage_subscription_created_idx').on(
      t.subscriptionId,
      t.createdAt,
    ),
    // Retention pruning scans by age across all subscribers.
    index('mcp_usage_created_idx').on(t.createdAt),
    // ONE composite FK instead of two independent ones: the denormalized
    // subscription_id must be the credential's actual owner, otherwise usage
    // could be billed to the wrong subscriber. NO ACTION on delete is
    // deliberate — usage rows are the audit trail.
    foreignKey({
      columns: [t.credentialId, t.subscriptionId],
      foreignColumns: [mcpCredentials.id, mcpCredentials.subscriptionId],
      name: 'mcp_usage_credential_subscription_fk',
    }),
    // Outcome is a closed set, a rejection is only meaningful with the reason
    // attached, and the pairing is enforced BOTH ways — an 'ok' row carrying an
    // error code would over-count rejections in any usage report that filters
    // on `error_code IS NOT NULL`.
    check(
      'mcp_usage_outcome_ck',
      sql`outcome IN ('ok','rejected')
        AND (outcome <> 'rejected' OR error_code IS NOT NULL)
        AND (outcome <> 'ok' OR error_code IS NULL)`,
    ),
    // Non-blank only — NOT a closed set. The tool/scope taxonomy is deliberately
    // enforced in code (see the table comment), but a blank value is never a
    // valid member of any taxonomy and silently pollutes per-tool billing
    // rollups, so it is rejected here.
    check(
      'mcp_usage_tool_scope_ck',
      sql`btrim(tool) <> '' AND btrim(scope) <> ''`,
    ),
  ],
)

// ---------------------------------------------------------------------------
// mcp_rate_windows — per-credential, fixed UTC calendar-day call counter
// (AD-14/AD-18).
//
// Deliberately NO surrogate id: the composite primary key IS the point. It is
// the ON CONFLICT target that lets the limiter test and increment in a single
// statement (never read-then-write):
//
//   INSERT INTO mcp_rate_windows (credential_id, window_date, call_count, updated_at)
//   VALUES ($1, $2, 1, now())
//   ON CONFLICT (credential_id, window_date)
//   DO UPDATE SET call_count = mcp_rate_windows.call_count + 1, updated_at = now()
//   RETURNING call_count;
//
// `windowDate` is a UTC calendar date string ('YYYY-MM-DD'), not a rolling
// window, so a client can predict its own reset.
// ---------------------------------------------------------------------------

export const mcpRateWindows = pgTable(
  'mcp_rate_windows',
  {
    // CASCADE, unlike the other mcp_* FKs: a rate window is an ephemeral daily
    // counter, not audit material, so there is no reason for it to have any say
    // in whether a credential can be deleted. (Deleting a credential that has
    // served traffic is still blocked — by mcp_usage, which IS the audit trail.
    // That is the intended gate; this table should not be a second one.)
    credentialId: uuid('credential_id')
      .notNull()
      .references(() => mcpCredentials.id, { onDelete: 'cascade' }),
    windowDate: text('window_date').notNull(),
    // NO .default(0) on purpose: the only write path inserts 1 (the call that
    // created the window). A 0 default would let an insert that omits the
    // column silently under-count by one.
    callCount: integer('call_count').notNull(),
    updatedAt: tstz('updated_at')
      .notNull()
      .default(sql`now()`)
      .$onUpdate(() => new Date()),
  },
  (t) => [
    primaryKey({ columns: [t.credentialId, t.windowDate] }),
    // The window key IS the cap. A malformed date ('2026-7-27' vs '2026-07-27')
    // would mint a fresh window and reset the limit, so the format is enforced
    // in the database, not just in the caller. The round-trip is what makes it
    // a REAL date: a shape-only regex accepts '2026-13-45', which is just as
    // good a fresh window as a misformatted one.
    //
    // The month/day ranges are IN the regex so out-of-range values ('2026-13-45',
    // '2026-07-32') are rejected by the pattern as a plain check violation
    // (SQLSTATE 23514) rather than reaching the date conversion. Postgres does
    // not guarantee AND evaluation order, so the conversion must not be the
    // thing that catches them.
    //
    // ONE residue is deliberate and documented: an in-range-but-impossible day
    // ('2026-02-30', '2027-02-29') passes the regex, and `to_date` is STRICT in
    // Postgres 17 — it raises 22008 (datetime field overflow) rather than
    // normalizing. So the row is still rejected, but with a DIFFERENT SQLSTATE.
    // A caller must treat both 23514 and 22008 as "bad window date", not just
    // 23514. Closing the gap entirely would need leap-year logic in the regex,
    // which is not worth it for a key one helper generates.
    check(
      'mcp_rate_windows_window_date_ck',
      sql`window_date ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
        AND window_date = to_char(to_date(window_date, 'YYYY-MM-DD'), 'YYYY-MM-DD')`,
    ),
    // The limiter only ever inserts 1 and increments. A zero or negative seed
    // would hand that credential extra headroom under the daily cap.
    check('mcp_rate_windows_call_count_ck', sql`call_count > 0`),
    // Retention pruning scans by day across all credentials, the same reason
    // mcp_usage has an index on created_at. Without it, deleting stale windows
    // is a full scan of a table that only ever grows.
    index('mcp_rate_windows_window_date_idx').on(t.windowDate),
  ],
)
