CREATE TYPE "public"."call_source" AS ENUM('key', 'trial');--> statement-breakpoint
CREATE TYPE "public"."call_status" AS ENUM('ok', 'client_aborted', 'upstream_error', 'failed_free');--> statement-breakpoint
CREATE TABLE "calls" (
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid,
	"key_id" uuid,
	"model_id" text NOT NULL,
	"kind" "model_kind" NOT NULL,
	"provider_id" text,
	"tok_in" integer DEFAULT 0 NOT NULL,
	"tok_out" integer DEFAULT 0 NOT NULL,
	"units" integer DEFAULT 0 NOT NULL,
	"held" numeric(38, 0) DEFAULT 0 NOT NULL,
	"cost" numeric(38, 0) DEFAULT 0 NOT NULL,
	"provider_cost" numeric(38, 0) DEFAULT 0 NOT NULL,
	"price_version" integer NOT NULL,
	"status" "call_status" NOT NULL,
	"source" "call_source" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "estimator_margins" (
	"model_id" text PRIMARY KEY NOT NULL,
	"margin_bps" integer NOT NULL,
	"overages" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provider_balances" (
	"provider_id" text PRIMARY KEY NOT NULL,
	"credits" numeric(38, 0) NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "model_catalog" ADD COLUMN "max_output" integer DEFAULT 4096 NOT NULL;--> statement-breakpoint
ALTER TABLE "model_catalog" ADD COLUMN "family" text DEFAULT 'generic' NOT NULL;--> statement-breakpoint
ALTER TABLE "model_catalog" ADD COLUMN "image_tokens" integer DEFAULT 1600 NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_routes" ADD COLUMN "enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_routes" ADD COLUMN "cost_in_per_1m" numeric(38, 0) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_routes" ADD COLUMN "cost_out_per_1m" numeric(38, 0) DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "pii_redaction" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "estimator_margins" ADD CONSTRAINT "estimator_margins_model_id_model_catalog_id_fk" FOREIGN KEY ("model_id") REFERENCES "public"."model_catalog"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provider_balances" ADD CONSTRAINT "provider_balances_provider_id_providers_id_fk" FOREIGN KEY ("provider_id") REFERENCES "public"."providers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "calls_created_idx" ON "calls" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "calls_account_created_idx" ON "calls" USING btree ("account_id","created_at");