import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

const WEEK_SECONDS = 7 * 24 * 60 * 60;

/**
 * A feed's entries per week: its entry count over the weeks since its oldest
 * entry, or NULL for a feed with no entries or under a week of them.
 */
export function entriesPerWeekSql(
  totalCount: SQLWrapper,
  oldestFetchedAt: SQLWrapper
): SQL<number | null> {
  const ageSeconds = sql`EXTRACT(EPOCH FROM (NOW() - ${oldestFetchedAt}))`;
  return sql<number | null>`
    CASE
      WHEN ${totalCount} = 0 THEN NULL
      WHEN ${oldestFetchedAt} IS NULL THEN NULL
      WHEN ${ageSeconds} < ${WEEK_SECONDS} THEN NULL
      ELSE ${totalCount}::float / (${ageSeconds} / ${WEEK_SECONDS})
    END
  `;
}
