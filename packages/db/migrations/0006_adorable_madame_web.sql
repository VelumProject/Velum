CREATE TYPE "public"."billing_status" AS ENUM('built', 'committed', 'empty', 'conflict');--> statement-breakpoint
CREATE TYPE "public"."buyback_run_kind" AS ENUM('buyback', 'burn');--> statement-breakpoint
CREATE TYPE "public"."buyback_run_status" AS ENUM('planned', 'funded', 'done', 'failed');--> statement-breakpoint
CREATE TYPE "public"."holder_epoch_status" AS ENUM('built', 'posted', 'empty', 'conflict');--> statement-breakpoint
ALTER TYPE "public"."journal_type" ADD VALUE 'revenue_split';--> statement-breakpoint
CREATE TABLE "billing_commitments" (
	"epoch" bigint PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"merkle_root" text,
	"total_calls" integer NOT NULL,
	"total_usd_micro" numeric(38, 0) NOT NULL,
	"status" "billing_status" NOT NULL,
	"tx_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"committed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "billing_receipts" (
	"call_id" uuid PRIMARY KEY NOT NULL,
	"epoch" bigint NOT NULL,
	"account_hmac" text NOT NULL,
	"model" text NOT NULL,
	"cost" numeric(38, 0) NOT NULL,
	"ts" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "buyback_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chain_id" integer NOT NULL,
	"kind" "buyback_run_kind" NOT NULL,
	"amount_micro" numeric(38, 0) DEFAULT 0 NOT NULL,
	"amount_raw" numeric(38, 0) NOT NULL,
	"burned_raw" numeric(38, 0),
	"fund_tx" text,
	"exec_tx" text,
	"status" "buyback_run_status" NOT NULL,
	"journal_tx_id" uuid,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "holder_epochs" (
	"epoch" bigint PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"start_ts" bigint NOT NULL,
	"end_ts" bigint NOT NULL,
	"pool_usd_micro" numeric(38, 0) NOT NULL,
	"allocated" numeric(38, 0) NOT NULL,
	"total_weight" numeric(38, 0) NOT NULL,
	"eligible" integer NOT NULL,
	"merkle_root" text,
	"tree_enc" text,
	"status" "holder_epoch_status" NOT NULL,
	"published_tx" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"posted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "holder_rewards" (
	"epoch" bigint NOT NULL,
	"account_id" uuid NOT NULL,
	"weight" numeric(38, 0) NOT NULL,
	"amount" numeric(38, 0) NOT NULL,
	"claimed" boolean DEFAULT false NOT NULL,
	"claim_ref" text,
	"relayed_at" timestamp with time zone,
	CONSTRAINT "holder_rewards_epoch_account_id_pk" PRIMARY KEY("epoch","account_id")
);
--> statement-breakpoint
CREATE TABLE "revenue_splits" (
	"epoch" bigint PRIMARY KEY NOT NULL,
	"revenue" numeric(38, 0) NOT NULL,
	"provider_actual" numeric(38, 0) NOT NULL,
	"provider" numeric(38, 0) NOT NULL,
	"treasury" numeric(38, 0) NOT NULL,
	"buyback" numeric(38, 0) NOT NULL,
	"holder" numeric(38, 0) NOT NULL,
	"bps" text NOT NULL,
	"journal_tx_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "assets" ADD COLUMN "haircut_bps" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "deposits" ADD COLUMN "burn_run_id" uuid;--> statement-breakpoint
ALTER TABLE "holder_rewards" ADD CONSTRAINT "holder_rewards_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "billing_receipts_epoch_idx" ON "billing_receipts" USING btree ("epoch");--> statement-breakpoint
CREATE UNIQUE INDEX "buyback_runs_open_uq" ON "buyback_runs" USING btree ("chain_id","kind") WHERE "buyback_runs"."status" in ('planned','funded');--> statement-breakpoint
CREATE INDEX "holder_rewards_open_idx" ON "holder_rewards" USING btree ("claimed","epoch") WHERE "holder_rewards"."claimed" = false;