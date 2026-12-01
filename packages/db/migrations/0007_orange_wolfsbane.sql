ALTER TYPE "public"."journal_type" ADD VALUE 'anon_issue';--> statement-breakpoint
ALTER TYPE "public"."journal_type" ADD VALUE 'anon_spend';--> statement-breakpoint
ALTER TYPE "public"."ledger_owner_type" ADD VALUE 'anon_pool';--> statement-breakpoint
ALTER TYPE "public"."call_source" ADD VALUE 'anon';--> statement-breakpoint
CREATE TABLE "anon_keys" (
	"id" text PRIMARY KEY NOT NULL,
	"denomination" numeric(38, 0) NOT NULL,
	"public_spki" text NOT NULL,
	"private_enc" text NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"issued" integer DEFAULT 0 NOT NULL,
	"spent" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "anon_nullifiers" (
	"nullifier" text PRIMARY KEY NOT NULL,
	"key_id" text NOT NULL,
	"call_id" uuid,
	"spent_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "ops_runs" (
	"name" text PRIMARY KEY NOT NULL,
	"last_run_at" timestamp with time zone NOT NULL,
	"last_ok_at" timestamp with time zone,
	"ok" boolean NOT NULL,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "service_heartbeats" (
	"service" text NOT NULL,
	"instance" text NOT NULL,
	"build_sha" text NOT NULL,
	"image_digest" text,
	"ready" boolean NOT NULL,
	"checks" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "service_heartbeats_service_instance_pk" PRIMARY KEY("service","instance")
);
--> statement-breakpoint
CREATE INDEX "anon_nullifiers_key_idx" ON "anon_nullifiers" USING btree ("key_id");