-- Ledger hard guarantees enforced by Postgres itself (defence in depth behind packages/ledger).

-- 1) Every journal tx must sum to zero. Deferred to COMMIT so multi-line inserts are checked as a whole.
CREATE OR REPLACE FUNCTION ledger_check_tx_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE s numeric;
BEGIN
  SELECT COALESCE(SUM(amount_signed), 0) INTO s FROM journal_entries WHERE tx_id = NEW.tx_id;
  IF s <> 0 THEN
    RAISE EXCEPTION 'journal tx % is unbalanced (sum=%)', NEW.tx_id, s USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER journal_entries_balanced
  AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION ledger_check_tx_balanced();
--> statement-breakpoint

-- 2) Append-only tables: journal_tx, journal_entries, audit_log.
CREATE OR REPLACE FUNCTION forbid_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only (% rejected)', TG_TABLE_NAME, TG_OP USING ERRCODE = '42501';
END $$;
--> statement-breakpoint
CREATE TRIGGER journal_entries_append_only BEFORE UPDATE OR DELETE ON journal_entries
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER journal_entries_no_truncate BEFORE TRUNCATE ON journal_entries
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER journal_tx_append_only BEFORE UPDATE OR DELETE ON journal_tx
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER journal_tx_no_truncate BEFORE TRUNCATE ON journal_tx
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
--> statement-breakpoint
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION forbid_mutation();
--> statement-breakpoint

-- 3) A closed hold can never be reopened or have its amounts changed.
CREATE OR REPLACE FUNCTION holds_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'holds rows cannot be deleted' USING ERRCODE = '42501';
  END IF;
  IF OLD.status <> 'open' THEN
    RAISE EXCEPTION 'hold % is already %', OLD.id, OLD.status USING ERRCODE = '42501';
  END IF;
  IF NEW.amount <> OLD.amount OR NEW.account_id <> OLD.account_id OR NEW.hold_tx_id <> OLD.hold_tx_id THEN
    RAISE EXCEPTION 'hold % immutable fields changed', OLD.id USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER holds_guard BEFORE UPDATE OR DELETE ON holds
  FOR EACH ROW EXECUTE FUNCTION holds_guard();
