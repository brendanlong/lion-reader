-- Delta-sync cursors (services/sync.ts) key on these tables' updated_at
-- (user_entries through changed_at). A stamp taken before its write commits
-- can sort before a cursor handed out in between, and the change is never
-- delivered (#2215). Any write that changes updated_at gets the database
-- clock, read in a BEFORE ROW trigger after the row lock is held, so the
-- remaining window is the rest of the writing statement and transaction.
-- Stamps also move strictly forward, so a write never leaves a row's stamp at
-- or behind where it was.
--
-- entries gets no trigger: any BEFORE UPDATE row trigger on it slows every
-- poll's last_seen_at update even when it doesn't fire, so the few writers of
-- its updated_at stamp it themselves, before the fan-out to user_entries
-- locks each holder's row, so a content change's window includes those waits.
--
-- Only functions and triggers change, so the previous release keeps working:
-- whatever it writes to updated_at is replaced the same way.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.stamp_updated_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.updated_at := clock_timestamp();
  ELSIF NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := GREATEST(clock_timestamp(), OLD.updated_at + interval '1 microsecond');
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.user_entries_changed_at() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Locked first, so the stamp is taken after waiting for a content change.
    SELECT e.updated_at INTO NEW.changed_at
      FROM entries e
      WHERE e.id = NEW.entry_id
      FOR SHARE;
    NEW.updated_at := clock_timestamp();
    NEW.changed_at := GREATEST(NEW.updated_at, NEW.changed_at);
  ELSIF NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
    -- Past changed_at, not just updated_at: sync tells a state change by
    -- updated_at > cursor, and a cursor can sit on a changed_at that's ahead.
    NEW.updated_at := GREATEST(clock_timestamp(), OLD.changed_at + interval '1 microsecond');
    NEW.changed_at := NEW.updated_at;
  ELSE
    NEW.changed_at := GREATEST(NEW.changed_at, NEW.updated_at);
  END IF;
  RETURN NEW;
END;
$$;
