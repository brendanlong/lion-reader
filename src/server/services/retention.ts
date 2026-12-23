/**
 * Retention cleanup for rows that expire but were never deleted (issue #953).
 *
 * Run by the `cleanup` singleton job once a day. Every row deleted here is
 * already dead to the application — expired/revoked credentials all fail
 * validation on their read paths — so deletion only reclaims space and index
 * bloat, never changes behavior.
 *
 * Terminal OPML imports are the exception to "dead credential": they remain
 * valid history but hold the full parsed OPML as JSONB, so they're aged out
 * after a retention window. The content-hash-keyed `entry_summaries` cache is
 * deliberately NOT swept here: it's deduplicated across entries by content
 * hash, so a row "orphaned" by one hard-deleted saved article may still back
 * another entry with identical content — deleting it by back-reference would
 * be unsafe. It's accepted as append-only.
 */

import { and, eq, inArray, lt, notExists, or, sql } from "drizzle-orm";
import type { Database } from "../db";
import {
  apiTokens,
  emailTokens,
  oauthAccessTokens,
  oauthAuthorizationCodes,
  oauthClients,
  oauthConsentGrants,
  oauthRefreshTokens,
  oauthTokenGrants,
  opmlImports,
  sessions,
} from "../db/schema";
import { pruneEntryTombstones } from "./entry-tombstones";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Grace period after expiry before a row is deleted. Generous slack for clock
 * skew and in-flight requests; these rows already fail validation everywhere.
 */
const EXPIRY_GRACE_MS = DAY_MS;

/**
 * How long revoked sessions and refresh tokens are retained after revocation.
 * Revoked refresh tokens are kept for a while so rotation reuse-detection
 * (spotting a stolen token being replayed) still has something to match.
 */
const REVOKED_RETENTION_MS = 30 * DAY_MS;

/**
 * How long an orphaned Dynamic Client Registration (RFC 7591) client is retained
 * before deletion. `/oauth/register` is open (no auth) and MCP clients such as
 * claude.ai re-register on every connect, so most rows never complete an
 * authorization; without cleanup they accumulate unbounded. A registration older
 * than this with no active consent grant is dead — the client
 * would have to re-register to be usable — so it's safe to remove. Kept generous
 * so a client mid-onboarding (registered, not yet authorized) isn't reaped.
 */
const ORPHANED_CLIENT_RETENTION_MS = 30 * DAY_MS;

/**
 * How long a terminal (completed/failed) OPML import is retained before deletion.
 * Each row holds the full parsed OPML (`feeds_data`) and per-feed results as
 * JSONB, so keeping them forever bloats the table; a month is ample for a user
 * to review a recent import's outcome. Only terminal imports are swept —
 * pending/processing rows are left untouched.
 */
const OPML_IMPORT_RETENTION_MS = 30 * DAY_MS;

/**
 * Row counts deleted by a cleanup run, keyed for job metadata/logging.
 */
export interface RetentionCleanupResult {
  sessions: number;
  apiTokens: number;
  emailTokens: number;
  oauthAuthorizationCodes: number;
  oauthAccessTokens: number;
  oauthRefreshTokens: number;
  oauthTokenGrants: number;
  oauthClients: number;
  opmlImports: number;
  entryTombstones: number;
}

/**
 * Deletes expired/revoked credentials, orphaned DCR clients and old OPML
 * imports.
 */
export async function runRetentionCleanup(db: Database): Promise<RetentionCleanupResult> {
  const now = Date.now();
  const nowDate = new Date(now);
  const expiryCutoff = new Date(now - EXPIRY_GRACE_MS);
  const revokedCutoff = new Date(now - REVOKED_RETENTION_MS);
  const orphanedClientCutoff = new Date(now - ORPHANED_CLIENT_RETENTION_MS);
  const opmlImportCutoff = new Date(now - OPML_IMPORT_RETENTION_MS);

  const expiredSessions = await db
    .delete(sessions)
    .where(or(lt(sessions.expiresAt, expiryCutoff), lt(sessions.revokedAt, revokedCutoff)));

  // API tokens mirror sessions: delete once expired past the grace window or
  // revoked past the revoked-retention window. Non-expiring tokens have a NULL
  // expires_at, and lt(NULL, …) is NULL (never true), so they're never swept
  // until revoked.
  const expiredApiTokens = await db
    .delete(apiTokens)
    .where(or(lt(apiTokens.expiresAt, expiryCutoff), lt(apiTokens.revokedAt, revokedCutoff)));

  const expiredEmailTokens = await db
    .delete(emailTokens)
    .where(lt(emailTokens.expiresAt, expiryCutoff));

  const expiredAuthCodes = await db
    .delete(oauthAuthorizationCodes)
    .where(lt(oauthAuthorizationCodes.expiresAt, expiryCutoff));

  // Refresh tokens reference access tokens with ON DELETE SET NULL, so bulk
  // deletes can't fail on FK order.
  const expiredAccessTokens = await db
    .delete(oauthAccessTokens)
    .where(
      or(
        lt(oauthAccessTokens.expiresAt, expiryCutoff),
        lt(oauthAccessTokens.revokedAt, revokedCutoff)
      )
    );

  const expiredRefreshTokens = await db
    .delete(oauthRefreshTokens)
    .where(
      or(
        lt(oauthRefreshTokens.expiresAt, expiryCutoff),
        lt(oauthRefreshTokens.revokedAt, revokedCutoff)
      )
    );

  // A grant whose last token was swept above is dead too. A grant commits
  // together with its first tokens, so a live one is never seen empty.
  const deadGrants = await db.delete(oauthTokenGrants).where(
    and(
      notExists(
        db
          .select({ one: sql`1` })
          .from(oauthAccessTokens)
          .where(eq(oauthAccessTokens.grantId, oauthTokenGrants.id))
      ),
      notExists(
        db
          .select({ one: sql`1` })
          .from(oauthRefreshTokens)
          .where(eq(oauthRefreshTokens.grantId, oauthTokenGrants.id))
      )
    )
  );

  // Orphaned Dynamic Client Registration clients (issue #975): every row in
  // oauth_clients comes from open /oauth/register (CIMD URL clients are resolved
  // on the fly and never stored). Delete old registrations that never became
  // usable — no active consent grant. Every token such a client holds hangs off
  // one (a token grant belongs to its consent grant), so no live token can
  // outlast it. clientId is a plain text column (no FK), so an active client is
  // protected by this NOT EXISTS check, not by referential integrity.
  const orphanedClients = await db.delete(oauthClients).where(
    and(
      lt(oauthClients.createdAt, orphanedClientCutoff),
      notExists(
        db
          .select({ one: sql`1` })
          .from(oauthConsentGrants)
          .where(eq(oauthConsentGrants.clientId, oauthClients.clientId))
      )
    )
  );

  // Terminal OPML imports past the retention window. createdAt is immutable, so
  // an import created over a month ago that reached a terminal state is long
  // done; pending/processing rows are excluded so an in-flight import is never
  // reaped.
  const oldOpmlImports = await db
    .delete(opmlImports)
    .where(
      and(
        inArray(opmlImports.status, ["completed", "failed"]),
        lt(opmlImports.createdAt, opmlImportCutoff)
      )
    );

  return {
    sessions: expiredSessions.rowCount ?? 0,
    apiTokens: expiredApiTokens.rowCount ?? 0,
    emailTokens: expiredEmailTokens.rowCount ?? 0,
    oauthAuthorizationCodes: expiredAuthCodes.rowCount ?? 0,
    oauthAccessTokens: expiredAccessTokens.rowCount ?? 0,
    oauthRefreshTokens: expiredRefreshTokens.rowCount ?? 0,
    oauthTokenGrants: deadGrants.rowCount ?? 0,
    oauthClients: orphanedClients.rowCount ?? 0,
    opmlImports: oldOpmlImports.rowCount ?? 0,
    entryTombstones: await pruneEntryTombstones(db, nowDate),
  };
}
