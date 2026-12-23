-- Delta-sync cursors (services/sync.ts) key on updated_at (user_entries
-- through changed_at), and sync tells new from changed by comparing created_at
-- (subscriptions: subscribed_at) with the same cursor. A stamp taken before
-- its write commits can sort before a cursor handed out in between, and the
-- change is never delivered (#2215). So the database stamps all of them from
-- its clock, in a BEFORE ROW trigger, which runs after the row lock is held:
-- the remaining window is the rest of the writing statement and transaction.
-- updated_at also moves strictly forward, so a write never leaves a row's
-- stamp at or behind where it was. Writing updated_at marks a change; the
-- value written is discarded.
--
-- Only functions and triggers change, so the previous release keeps working:
-- whatever it writes is replaced the same way.
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.stamp_change_times() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.updated_at := clock_timestamp();
    NEW.created_at := NEW.updated_at;
  ELSIF NEW.updated_at IS DISTINCT FROM OLD.updated_at THEN
    NEW.updated_at := GREATEST(clock_timestamp(), OLD.updated_at + interval '1 microsecond');
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
-- A resubscribe rewrites subscribed_at, which sync reads as "created".
CREATE OR REPLACE FUNCTION public.stamp_subscription_times() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.updated_at := clock_timestamp();
    NEW.created_at := NEW.updated_at;
    NEW.subscribed_at := NEW.updated_at;
  ELSIF NEW.updated_at IS DISTINCT FROM OLD.updated_at
     OR NEW.subscribed_at IS DISTINCT FROM OLD.subscribed_at THEN
    NEW.updated_at := GREATEST(clock_timestamp(), OLD.updated_at + interval '1 microsecond');
    IF NEW.subscribed_at IS DISTINCT FROM OLD.subscribed_at THEN
      NEW.subscribed_at := NEW.updated_at;
    END IF;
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
