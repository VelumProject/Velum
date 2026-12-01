CREATE TYPE "public"."claim_status" AS ENUM('pending', 'credited', 'review', 'reorged');--> statement-breakpoint
CREATE TYPE "public"."deposit_status" AS ENUM('pending', 'confirmed', 'credited', 'review', 'reorged', 'rejected');--> statement-breakpoint
CREATE TYPE "public"."stake_event_kind" AS ENUM('staked', 'unstake_requested', 'withdrawn');--> statement-breakpoint
CREATE TYPE "public"."sweep_status" AS ENUM('planned', 'submitted', 'confirmed', 'failed', 'dry_run');--> statement-breakpoint
CREATE TABLE "buyback_events" (
	"ref" text PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"kind" text NOT NULL,
	"amount_in_raw" numeric(38, 0) DEFAULT 0 NOT NULL,
	"amount_burned_raw" numeric(38, 0) NOT NULL,
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"tx_hash" text NOT NULL,
	"removed" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "chain_blocks" (
	"chain_id" integer NOT NULL,
	"number" bigint NOT NULL,
	"hash" text NOT NULL,
	"parent_hash" text NOT NULL,
	CONSTRAINT "chain_blocks_chain_id_number_pk" PRIMARY KEY("chain_id","number")
);
--> statement-breakpoint
CREATE TABLE "chain_cursors" (
	"chain_id" integer NOT NULL,
	"stream" text NOT NULL,
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chain_cursors_chain_id_stream_pk" PRIMARY KEY("chain_id","stream")
);
--> statement-breakpoint
CREATE TABLE "chain_leases" (
	"chain_id" integer PRIMARY KEY NOT NULL,
	"holder" text NOT NULL,
	"until" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "credit_claims" (
	"ref" text PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"epoch" bigint NOT NULL,
	"account_hmac" text NOT NULL,
	"account_id" uuid,
	"amount_micro" numeric(38, 0) NOT NULL,
	"status" "claim_status" DEFAULT 'pending' NOT NULL,
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"journal_tx_id" uuid,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deposit_addresses" (
	"account_id" uuid NOT NULL,
	"chain_id" integer NOT NULL,
	"address" text NOT NULL,
	"salt" text NOT NULL,
	"deployed" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deposit_addresses_account_id_chain_id_pk" PRIMARY KEY("account_id","chain_id"),
	CONSTRAINT "deposit_addresses_chain_addr_uq" UNIQUE("chain_id","address")
);
--> statement-breakpoint
CREATE TABLE "deposits" (
	"ref" text PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"chain_id" integer NOT NULL,
	"asset_id" integer NOT NULL,
	"forwarder" text NOT NULL,
	"amount_raw" numeric(38, 0) NOT NULL,
	"usd_micro" numeric(38, 0),
	"status" "deposit_status" DEFAULT 'pending' NOT NULL,
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"tx_hash" text NOT NULL,
	"log_index" integer NOT NULL,
	"journal_tx_id" uuid,
	"reversal_tx_id" uuid,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"credited_at" timestamp with time zone,
	"swept_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "stake_events" (
	"ref" text PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"kind" "stake_event_kind" NOT NULL,
	"position_id" bigint NOT NULL,
	"owner_hmac" text NOT NULL,
	"account_id" uuid,
	"amount_raw" numeric(38, 0) DEFAULT 0 NOT NULL,
	"tier" integer,
	"weight" numeric(38, 0) DEFAULT 0 NOT NULL,
	"block_number" bigint NOT NULL,
	"block_hash" text NOT NULL,
	"block_time" bigint NOT NULL,
	"removed" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stakes" (
	"chain_id" integer NOT NULL,
	"position_id" bigint NOT NULL,
	"owner_hmac" text NOT NULL,
	"account_id" uuid,
	"amount_raw" numeric(38, 0) NOT NULL,
	"tier" integer NOT NULL,
	"weight" numeric(38, 0) NOT NULL,
	"since_block" bigint NOT NULL,
	"state" text NOT NULL,
	CONSTRAINT "stakes_chain_id_position_id_pk" PRIMARY KEY("chain_id","position_id")
);
--> statement-breakpoint
CREATE TABLE "sweeps" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chain_id" integer NOT NULL,
	"asset_id" integer,
	"forwarders" text[] NOT NULL,
	"amount_raw" numeric(38, 0) NOT NULL,
	"tx_hash" text,
	"status" "sweep_status" NOT NULL,
	"gas_used" bigint,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "chains" ADD COLUMN "use_finality" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "chains" ADD COLUMN "contracts" jsonb;--> statement-breakpoint
ALTER TABLE "deposit_addresses" ADD CONSTRAINT "deposit_addresses_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deposit_addresses" ADD CONSTRAINT "deposit_addresses_chain_id_chains_chain_id_fk" FOREIGN KEY ("chain_id") REFERENCES "public"."chains"("chain_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deposits" ADD CONSTRAINT "deposits_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deposits" ADD CONSTRAINT "deposits_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sweeps" ADD CONSTRAINT "sweeps_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "deposits_account_idx" ON "deposits" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE INDEX "deposits_open_idx" ON "deposits" USING btree ("chain_id","status","block_number") WHERE "deposits"."status" in ('pending','confirmed');--> statement-breakpoint
CREATE INDEX "sweeps_chain_idx" ON "sweeps" USING btree ("chain_id","created_at");