CREATE TYPE "public"."account_status" AS ENUM('active', 'suspended', 'closed');--> statement-breakpoint
CREATE TYPE "public"."audit_actor" AS ENUM('admin', 'system');--> statement-breakpoint
CREATE TYPE "public"."hold_status" AS ENUM('open', 'settled', 'released');--> statement-breakpoint
CREATE TYPE "public"."journal_type" AS ENUM('deposit', 'hold', 'settle', 'release', 'credit', 'promo', 'refund', 'holder_credit', 'buyback', 'reversal', 'adjustment');--> statement-breakpoint
CREATE TYPE "public"."ledger_kind" AS ENUM('available', 'held');--> statement-breakpoint
CREATE TYPE "public"."ledger_owner_type" AS ENUM('user', 'treasury', 'provider_cost', 'promo', 'holder_pool', 'burn_reserve', 'fees');--> statement-breakpoint
CREATE TYPE "public"."asset_kind" AS ENUM('stable', 'token');--> statement-breakpoint
CREATE TYPE "public"."model_kind" AS ENUM('chat', 'embedding', 'image', 'video', 'audio');--> statement-breakpoint
CREATE TYPE "public"."provider_kind" AS ENUM('openai_compat', 'anthropic', 'google', 'media_async', 'tee', 'mock');--> statement-breakpoint
CREATE TABLE "accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"addr_hmac" text NOT NULL,
	"addr_enc" text NOT NULL,
	"status" "account_status" DEFAULT 'active' NOT NULL,
	"tier" text DEFAULT 'standard' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "accounts_addr_hmac_unique" UNIQUE("addr_hmac")
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"actor" "audit_actor" NOT NULL,
	"actor_id" text,
	"action" text NOT NULL,
	"target" text,
	"diff" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "balances_cache" (
	"ledger_account_id" uuid PRIMARY KEY NOT NULL,
	"amount" numeric(38, 0) DEFAULT 0 NOT NULL,
	"version" bigint DEFAULT 0 NOT NULL,
	"floor_zero" boolean NOT NULL,
	CONSTRAINT "balances_cache_floor" CHECK (NOT "balances_cache"."floor_zero" OR "balances_cache"."amount" >= 0)
);
--> statement-breakpoint
CREATE TABLE "holds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"available_la" uuid NOT NULL,
	"held_la" uuid NOT NULL,
	"amount" numeric(38, 0) NOT NULL,
	"captured" numeric(38, 0) DEFAULT 0 NOT NULL,
	"released" numeric(38, 0) DEFAULT 0 NOT NULL,
	"overage" numeric(38, 0) DEFAULT 0 NOT NULL,
	"status" "hold_status" DEFAULT 'open' NOT NULL,
	"hold_tx_id" uuid NOT NULL,
	"final_tx_id" uuid,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "holds_hold_tx_id_unique" UNIQUE("hold_tx_id"),
	CONSTRAINT "holds_amount_pos" CHECK ("holds"."amount" > 0),
	CONSTRAINT "holds_close_sum" CHECK ("holds"."status" = 'open' OR "holds"."captured" + "holds"."released" = "holds"."amount")
);
--> statement-breakpoint
CREATE TABLE "journal_entries" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"tx_id" uuid NOT NULL,
	"ledger_account_id" uuid NOT NULL,
	"amount_signed" numeric(38, 0) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "journal_entries_nonzero" CHECK ("journal_entries"."amount_signed" <> 0)
);
--> statement-breakpoint
CREATE TABLE "journal_tx" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"type" "journal_type" NOT NULL,
	"idem_key" text NOT NULL,
	"meta" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "journal_tx_idem_key_unique" UNIQUE("idem_key")
);
--> statement-breakpoint
CREATE TABLE "ledger_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_type" "ledger_owner_type" NOT NULL,
	"owner_id" uuid,
	"currency" text DEFAULT 'USD_MICRO' NOT NULL,
	"kind" "ledger_kind" NOT NULL,
	"allow_negative" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_accounts_owner_uq" UNIQUE NULLS NOT DISTINCT("owner_type","owner_id","currency","kind"),
	CONSTRAINT "ledger_accounts_user_owner" CHECK (("ledger_accounts"."owner_type" = 'user') = ("ledger_accounts"."owner_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "assets" (
	"id" serial PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"address" text NOT NULL,
	"symbol" text NOT NULL,
	"decimals" integer NOT NULL,
	"kind" "asset_kind" NOT NULL,
	"price_source" text NOT NULL,
	"review_threshold_usd" numeric(38, 0) NOT NULL,
	CONSTRAINT "assets_chain_addr_uq" UNIQUE("chain_id","address")
);
--> statement-breakpoint
CREATE TABLE "chains" (
	"id" serial PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"name" text NOT NULL,
	"rpc_urls" text[] NOT NULL,
	"confirmations" integer NOT NULL,
	"block_time_ms" integer NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	CONSTRAINT "chains_chain_id_unique" UNIQUE("chain_id")
);
--> statement-breakpoint
CREATE TABLE "model_catalog" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"maker" text NOT NULL,
	"kind" "model_kind" NOT NULL,
	"context" integer NOT NULL,
	"vision" boolean DEFAULT false NOT NULL,
	"tools" boolean DEFAULT false NOT NULL,
	"free_trial" boolean DEFAULT false NOT NULL,
	"sealed" boolean DEFAULT false NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "model_prices" (
	"model_id" text NOT NULL,
	"version" integer NOT NULL,
	"in_per_1m" numeric(38, 0) NOT NULL,
	"out_per_1m" numeric(38, 0) NOT NULL,
	"unit_price" numeric(38, 0) DEFAULT 0 NOT NULL,
	"list_price" numeric(38, 0),
	"list_source" text,
	"effective_from" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "model_prices_model_id_version_pk" PRIMARY KEY("model_id","version")
);
--> statement-breakpoint
CREATE TABLE "provider_routes" (
	"model_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"upstream_model" text NOT NULL,
	"priority" integer DEFAULT 0 NOT NULL,
	"weight" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "provider_routes_model_id_provider_id_pk" PRIMARY KEY("model_id","provider_id")
);
--> statement-breakpoint
CREATE TABLE "providers" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" "provider_kind" NOT NULL,
	"base_url" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
ALTER TABLE "balances_cache" ADD CONSTRAINT "balances_cache_ledger_account_id_ledger_accounts_id_fk" FOREIGN KEY ("ledger_account_id") REFERENCES "public"."ledger_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holds" ADD CONSTRAINT "holds_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holds" ADD CONSTRAINT "holds_available_la_ledger_accounts_id_fk" FOREIGN KEY ("available_la") REFERENCES "public"."ledger_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holds" ADD CONSTRAINT "holds_held_la_ledger_accounts_id_fk" FOREIGN KEY ("held_la") REFERENCES "public"."ledger_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holds" ADD CONSTRAINT "holds_hold_tx_id_journal_tx_id_fk" FOREIGN KEY ("hold_tx_id") REFERENCES "public"."journal_tx"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "holds" ADD CONSTRAINT "holds_final_tx_id_journal_tx_id_fk" FOREIGN KEY ("final_tx_id") REFERENCES "public"."journal_tx"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_tx_id_journal_tx_id_fk" FOREIGN KEY ("tx_id") REFERENCES "public"."journal_tx"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_ledger_account_id_ledger_accounts_id_fk" FOREIGN KEY ("ledger_account_id") REFERENCES "public"."ledger_accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_accounts" ADD CONSTRAINT "ledger_accounts_owner_id_accounts_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assets" ADD CONSTRAINT "assets_chain_id_chains_chain_id_fk" FOREIGN KEY ("chain_id") REFERENCES "public"."chains"("chain_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "model_prices" ADD CONSTRAINT "model_prices_model_id_model_catalog_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."model_catalog"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_routes" ADD CONSTRAINT "provider_routes_model_id_model_catalog_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."model_catalog"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_routes" ADD CONSTRAINT "provider_routes_provider_id_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."providers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_log_created_idx" ON "audit_log" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "holds_open_expiry_idx" ON "holds" USING btree ("expires_at") WHERE "holds"."status" = 'open';--> statement-breakpoint
CREATE INDEX "journal_entries_tx_idx" ON "journal_entries" USING btree ("tx_id");--> statement-breakpoint
CREATE INDEX "journal_entries_account_idx" ON "journal_entries" USING btree ("ledger_account_id");