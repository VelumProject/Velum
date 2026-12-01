CREATE TABLE "pause_switches" (
	"name" text PRIMARY KEY NOT NULL,
	"paused" boolean NOT NULL,
	"reason" text,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "promo_codes" (
	"code_hash" text PRIMARY KEY NOT NULL,
	"label" text NOT NULL,
	"amount" numeric(38, 0) NOT NULL,
	"max_redemptions" integer NOT NULL,
	"redeemed" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone,
	"sybil_rules" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"disabled" boolean DEFAULT false NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "promo_redeemed_cap" CHECK ("promo_codes"."redeemed" <= "promo_codes"."max_redemptions"),
	CONSTRAINT "promo_amount_pos" CHECK ("promo_codes"."amount" > 0)
);
--> statement-breakpoint
CREATE TABLE "promo_redemptions" (
	"code_hash" text NOT NULL,
	"account_id" uuid NOT NULL,
	"addr_hmac" text NOT NULL,
	"journal_tx_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "promo_redemptions_code_hash_addr_hmac_pk" PRIMARY KEY("code_hash","addr_hmac"),
	CONSTRAINT "promo_redemptions_account_uq" UNIQUE("code_hash","account_id")
);
--> statement-breakpoint
ALTER TABLE "promo_redemptions" ADD CONSTRAINT "promo_redemptions_code_hash_promo_codes_code_hash_fk" FOREIGN KEY ("code_hash") REFERENCES "public"."promo_codes"("code_hash") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "promo_redemptions" ADD CONSTRAINT "promo_redemptions_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;