-- Where a user stopped reading each entry (#2490). Its own table rather than a
-- user_entries column: a position is written every few seconds of reading, and
-- an update of user_entries runs its statement triggers and churns its indexes.
-- The foreign key share-locks user_entries; the new table has no other users.
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS entry_reading_positions (
  user_id uuid NOT NULL,
  entry_id uuid NOT NULL,
  element integer NOT NULL CHECK (element >= 0),
  fingerprint text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, entry_id),
  FOREIGN KEY (user_id, entry_id) REFERENCES user_entries (user_id, entry_id)
    ON UPDATE CASCADE ON DELETE CASCADE
);
