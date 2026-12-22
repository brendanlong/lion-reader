import { sql } from "drizzle-orm";

import { entries } from "@/server/db/schema";

/**
 * The `updated_at` for a write that changes an entry's content: the database
 * clock, strictly past the stored stamp (which may be ahead of it), because the
 * `entries_changed_at` trigger only carries a newer stamp onto its holders'
 * `user_entries.changed_at`. `entries` has no stamping trigger of its own (see
 * migration 0199).
 */
export const nextEntryUpdatedAt = sql`GREATEST(clock_timestamp(), ${entries.updatedAt} + interval '1 microsecond')`;
