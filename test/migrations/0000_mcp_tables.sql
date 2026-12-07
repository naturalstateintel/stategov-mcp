-- The entitlements store, created in one step from stategov-app migrations
-- 0021, 0023, 0024 and 0025 (the mcp_* tables). Only change: no FK from
-- mcp_subscriptions.tenant_id to the legacy tenants table, which is not here.
CREATE TABLE "mcp_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subscription_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"token_prefix" text NOT NULL,
	"label" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "mcp_credentials_id_subscription_uq" UNIQUE("id","subscription_id"),
	CONSTRAINT "mcp_credentials_token_hash_ck" CHECK (token_hash ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "mcp_credentials_token_prefix_ck" CHECK (btrim(token_prefix) <> '' AND length(token_prefix) <= 16)
);
--> statement-breakpoint
CREATE TABLE "mcp_rate_windows" (
	"credential_id" uuid NOT NULL,
	"window_date" text NOT NULL,
	"call_count" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_rate_windows_credential_id_window_date_pk" PRIMARY KEY("credential_id","window_date"),
	CONSTRAINT "mcp_rate_windows_window_date_ck" CHECK (window_date ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$'
        AND window_date = to_char(to_date(window_date, 'YYYY-MM-DD'), 'YYYY-MM-DD')),
	CONSTRAINT "mcp_rate_windows_call_count_ck" CHECK (call_count > 0)
);
--> statement-breakpoint
CREATE TABLE "mcp_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"stripe_customer_id" text,
	"stripe_subscription_id" text,
	"tier" text DEFAULT 'free' NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"tenant_id" uuid,
	"email" text,
	"current_period_end" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_subscriptions_identity_ck" CHECK (nullif(btrim(stripe_customer_id), '') IS NOT NULL
        OR nullif(btrim(email), '') IS NOT NULL
        OR tenant_id IS NOT NULL),
	CONSTRAINT "mcp_subscriptions_stripe_ids_ck" CHECK ((stripe_customer_id IS NULL OR btrim(stripe_customer_id) <> '')
        AND (stripe_subscription_id IS NULL OR btrim(stripe_subscription_id) <> ''))
);
--> statement-breakpoint
CREATE TABLE "mcp_usage" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"credential_id" uuid NOT NULL,
	"subscription_id" uuid NOT NULL,
	"tool" text NOT NULL,
	"scope" text NOT NULL,
	"outcome" text NOT NULL,
	"error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "mcp_usage_outcome_ck" CHECK (outcome IN ('ok','rejected')
        AND (outcome <> 'rejected' OR error_code IS NOT NULL)
        AND (outcome <> 'ok' OR error_code IS NULL)),
	CONSTRAINT "mcp_usage_tool_scope_ck" CHECK (btrim(tool) <> '' AND btrim(scope) <> '')
);
--> statement-breakpoint
ALTER TABLE "mcp_credentials" ADD CONSTRAINT "mcp_credentials_subscription_id_mcp_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."mcp_subscriptions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_rate_windows" ADD CONSTRAINT "mcp_rate_windows_credential_id_mcp_credentials_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."mcp_credentials"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_usage" ADD CONSTRAINT "mcp_usage_credential_subscription_fk" FOREIGN KEY ("credential_id","subscription_id") REFERENCES "public"."mcp_credentials"("id","subscription_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_credentials_token_hash_uq" ON "mcp_credentials" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "mcp_credentials_token_prefix_idx" ON "mcp_credentials" USING btree ("token_prefix");--> statement-breakpoint
CREATE INDEX "mcp_credentials_subscription_idx" ON "mcp_credentials" USING btree ("subscription_id");--> statement-breakpoint
CREATE INDEX "mcp_rate_windows_window_date_idx" ON "mcp_rate_windows" USING btree ("window_date");--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_subscriptions_stripe_customer_uq" ON "mcp_subscriptions" USING btree ("stripe_customer_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_subscriptions_stripe_subscription_uq" ON "mcp_subscriptions" USING btree ("stripe_subscription_id");--> statement-breakpoint
CREATE UNIQUE INDEX "mcp_subscriptions_tenant_uq" ON "mcp_subscriptions" USING btree ("tenant_id") WHERE tenant_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "mcp_usage_credential_created_idx" ON "mcp_usage" USING btree ("credential_id","created_at");--> statement-breakpoint
CREATE INDEX "mcp_usage_subscription_created_idx" ON "mcp_usage" USING btree ("subscription_id","created_at");--> statement-breakpoint
CREATE INDEX "mcp_usage_created_idx" ON "mcp_usage" USING btree ("created_at");
--> statement-breakpoint
CREATE TABLE "mcp_stripe_events" (
	"event_id" text PRIMARY KEY NOT NULL,
	"type" text NOT NULL,
	"subscription_id" uuid,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mcp_subscriptions" ADD COLUMN "last_stripe_event_at" timestamp with time zone;--> statement-breakpoint
-- ON DELETE SET NULL, not NO ACTION: this table is an AUDIT TRAIL. NO ACTION
-- would make a subscription row undeletable while any event references it,
-- which is the opposite of preserving the record — the ledger row must survive
-- the subscription's deletion, orphaned but intact.
ALTER TABLE "mcp_stripe_events" ADD CONSTRAINT "mcp_stripe_events_subscription_id_mcp_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."mcp_subscriptions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
-- Both checks are added NOT VALID ON PURPOSE. A validating ADD CONSTRAINT scans
-- every existing row under an ACCESS EXCLUSIVE lock, and ONE pre-existing row
-- outside the new sets (this column was free text until now) aborts the whole
-- migration — which runs in Railway's preDeploy, so it would roll back the
-- deploy rather than merely skip the constraint. NOT VALID still enforces every
-- INSERT and UPDATE from here on, which is the entire point of these guards; a
-- later migration can `VALIDATE CONSTRAINT` once the existing rows are audited.
ALTER TABLE "mcp_subscriptions" ADD CONSTRAINT "mcp_subscriptions_tier_ck" CHECK (tier IN ('free','builder')) NOT VALID;--> statement-breakpoint
ALTER TABLE "mcp_subscriptions" ADD CONSTRAINT "mcp_subscriptions_status_ck" CHECK (status IN ('active','trialing','past_due','canceled','unpaid','incomplete','incomplete_expired','paused')) NOT VALID;--> statement-breakpoint
-- Story 2.2. The single-use bridge from a paid Stripe checkout session to the
-- credential the buyer actually holds.
--
-- The webhook cannot both discard a plaintext token (AD-13) and show it to the
-- buyer later, so it provisions the ENTITLEMENT — a subscription row plus one
-- row here — and the reveal page redeems this claim, minting the credential at
-- that moment. Note what is absent: there is NO column that can hold a token,
-- only the FK to the credential that was minted from this claim.
--
-- The PK is Stripe's own `cs_…` session id. That is the idempotency mechanism
-- (a redelivered completed event conflicts and inserts nothing) AND the whole
-- authorization for the claim endpoint — high-entropy, reaching only the
-- buyer's browser, single-use, and time-bounded in code by
-- MCP_CREDENTIAL_CLAIM_WINDOW_HOURS.
CREATE TABLE "mcp_credential_claims" (
	"stripe_checkout_session_id" text PRIMARY KEY NOT NULL,
	"subscription_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"claimed_at" timestamp with time zone,
	"credential_id" uuid,
	-- Unlike 0023's NOT VALID checks, both of these are declared inline and
	-- validated: the table is created empty in this same statement, so there is
	-- no pre-existing row a validating scan could trip over.
	--
	-- Blank is not an id. Without this, a `''` PK inserts once and then collides
	-- with every later blank, which the claim endpoint would read as "already
	-- claimed" for an entirely unrelated buyer.
	CONSTRAINT "mcp_credential_claims_session_id_ck" CHECK (btrim(stripe_checkout_session_id) <> ''),
	-- The claimed pair moves together or not at all, so "is this claim spent?"
	-- is decidable from either column. A half-set row would make the redemption
	-- guard's `claimed_at IS NULL` predicate lie in one direction or the other.
	CONSTRAINT "mcp_credential_claims_claimed_pair_ck" CHECK ((claimed_at IS NULL) = (credential_id IS NULL))
);
--> statement-breakpoint
-- NO ACTION on both FKs, matching `mcp_credentials`: a claim is a payment
-- record, so it must neither vanish (CASCADE) nor quietly detach (SET NULL)
-- when the subscription or credential it names is removed.
ALTER TABLE "mcp_credential_claims" ADD CONSTRAINT "mcp_credential_claims_subscription_id_mcp_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."mcp_subscriptions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mcp_credential_claims" ADD CONSTRAINT "mcp_credential_claims_credential_id_mcp_credentials_id_fk" FOREIGN KEY ("credential_id") REFERENCES "public"."mcp_credentials"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- "Every claim this subscriber redeemed" is the support lookup, and Postgres
-- gives a referencing FK column no index of its own.
CREATE INDEX "mcp_credential_claims_subscription_idx" ON "mcp_credential_claims" USING btree ("subscription_id");
--> statement-breakpoint
ALTER TABLE "mcp_subscriptions" ADD COLUMN "email_entitled" boolean DEFAULT false NOT NULL;