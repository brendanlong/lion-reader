/**
 * Saved reading positions (#2490): where the user stopped reading each entry,
 * synced across their devices. What a position names, and how readers find it
 * again, is in `src/lib/narration/reading-position.ts`.
 */

import { z } from "zod";
import { and, eq, sql } from "drizzle-orm";
import type { db as dbType } from "@/server/db";
import { entryReadingPositions, userEntries } from "@/server/db/schema";
import { errors } from "@/server/errors";
import { READING_POSITION_FINGERPRINT_LENGTH } from "@/lib/narration/reading-position";

export const readingPositionSchema = z.object({
  element: z.number().int().min(0),
  fingerprint: z.string().max(READING_POSITION_FINGERPRINT_LENGTH),
  /** When the reader was there, on the server clock. */
  updatedAt: z.date(),
});

export type StoredReadingPosition = z.infer<typeof readingPositionSchema>;

const positionFields = {
  element: entryReadingPositions.element,
  fingerprint: entryReadingPositions.fingerprint,
  updatedAt: entryReadingPositions.updatedAt,
};

/** The user's position in an entry, or null if they have none. */
export async function getReadingPosition(
  db: typeof dbType,
  userId: string,
  entryId: string
): Promise<StoredReadingPosition | null> {
  const [row] = await db
    .select(positionFields)
    .from(entryReadingPositions)
    .where(
      and(eq(entryReadingPositions.userId, userId), eq(entryReadingPositions.entryId, entryId))
    );
  return row ?? null;
}

/**
 * Records that the user was at `position` in an entry at `at`, unless a later
 * position is already stored (an offline write replayed late), and returns the
 * stored one.
 *
 * @throws entryNotFound if the user has no such entry
 */
export async function setReadingPosition(
  db: typeof dbType,
  userId: string,
  entryId: string,
  position: { element: number; fingerprint: string },
  at: Date
): Promise<StoredReadingPosition> {
  const [written] = await db
    .insert(entryReadingPositions)
    .select(
      db
        .select({
          userId: userEntries.userId,
          entryId: userEntries.entryId,
          element: sql<number>`${position.element}::integer`.as("element"),
          fingerprint: sql<string>`${position.fingerprint}::text`.as("fingerprint"),
          updatedAt: sql<Date>`${at.toISOString()}::timestamptz`.as("updated_at"),
        })
        .from(userEntries)
        .where(and(eq(userEntries.userId, userId), eq(userEntries.entryId, entryId)))
    )
    .onConflictDoUpdate({
      target: [entryReadingPositions.userId, entryReadingPositions.entryId],
      set: {
        element: sql`excluded.element`,
        fingerprint: sql`excluded.fingerprint`,
        updatedAt: sql`excluded.updated_at`,
      },
      setWhere: sql`excluded.updated_at > ${entryReadingPositions.updatedAt}`,
    })
    .returning(positionFields);
  if (written) return written;

  // Nothing written: a later position is stored, or there's no entry.
  const stored = await getReadingPosition(db, userId, entryId);
  if (!stored) throw errors.entryNotFound();
  return stored;
}
