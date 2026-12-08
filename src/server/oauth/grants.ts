/**
 * OAuth consent grants: recording a user's consent to a client,
 * and the Settings → Connected Apps listing and revocation.
 */

import { eq, and, desc, isNotNull, max } from "drizzle-orm";
import { db, type DbOrTx } from "@/server/db";
import { oauthClients, oauthConsentGrants, oauthTokenGrants } from "@/server/db/schema";
import { generateUuidv7 } from "@/lib/uuidv7";
import { APP_CLIENT_ID, getAppClient } from "./app-client";
import { cimdClientHost, PINNED_CLIENT_METADATA } from "./cimd";
import { connectedAppDestinations } from "./client-identity";
import { deleteTokenGrants } from "./service";
import { logger } from "@/lib/logger";

/**
 * Records user consent for a client and returns the consent grant's id.
 * Re-consenting to a live grant keeps it, and the token grants under it.
 */
export async function recordConsent(
  userId: string,
  clientId: string,
  scopes: string[]
): Promise<string> {
  const [grant] = await db
    .insert(oauthConsentGrants)
    .values({
      id: generateUuidv7(),
      userId,
      clientId,
      scopes,
    })
    .onConflictDoUpdate({
      target: [oauthConsentGrants.userId, oauthConsentGrants.clientId],
      set: { scopes, updatedAt: new Date() },
    })
    .returning({ id: oauthConsentGrants.id });
  return grant.id;
}

/**
 * A consent grant as presented to the user in Settings.
 *
 * CIMD clients are never stored in `oauth_clients`, so a grant to one has no
 * name here: `clientHost` (the client_id URL's hostname) is its only identity
 * we can vouch for. We deliberately don't re-fetch metadata documents to label
 * a list — that would be one outbound fetch per row, on a page render, for a
 * self-asserted name and redirect URIs.
 */
export interface UserConsentGrantSummary extends ReturnType<typeof connectedAppDestinations> {
  clientId: string;
  /** Name from our own client registry; null for CIMD clients. */
  clientName: string | null;
  /** Hostname of a CIMD client's client_id URL; null for registered clients. */
  clientHost: string | null;
  scopes: string[];
  /** When consent was last recorded — re-consenting refreshes it. */
  grantedAt: Date;
  /**
   * Most recent use of a token for this client. Null once every authorization
   * that recorded one has lapsed (its refresh token expired), so "no recent
   * use", not "never used".
   */
  lastUsedAt: Date | null;
}

/**
 * Lists the user's active consent grants for the Settings UI.
 */
export async function listUserConsentGrants(userId: string): Promise<UserConsentGrantSummary[]> {
  const grants = await db
    .select({
      clientId: oauthConsentGrants.clientId,
      clientName: oauthClients.name,
      redirectUris: oauthClients.redirectUris,
      scopes: oauthConsentGrants.scopes,
      grantedAt: oauthConsentGrants.updatedAt,
    })
    .from(oauthConsentGrants)
    .leftJoin(oauthClients, eq(oauthClients.clientId, oauthConsentGrants.clientId))
    .where(eq(oauthConsentGrants.userId, userId))
    .orderBy(desc(oauthConsentGrants.updatedAt));

  const lastUsedByClient = await getUserClientsLastUsed(userId);

  return grants.map((grant) => {
    // The built-in app client has no oauth_clients row.
    const builtIn = grant.clientId === APP_CLIENT_ID ? getAppClient() : null;
    const clientName = builtIn?.name ?? grant.clientName;
    return {
      clientId: grant.clientId,
      clientName,
      clientHost: cimdClientHost(grant.clientId, { fromDatabase: clientName !== null }),
      // A CIMD client's redirect URIs aren't stored, and we don't fetch its
      // document to label a list (see above), so only pinned ones are known.
      ...connectedAppDestinations(
        grant.clientId,
        grant.redirectUris ?? PINNED_CLIENT_METADATA.get(grant.clientId)?.redirect_uris ?? []
      ),
      scopes: grant.scopes,
      grantedAt: grant.grantedAt,
      lastUsedAt: lastUsedByClient.get(grant.clientId) ?? null,
    };
  });
}

/**
 * When each client last used one of the user's tokens, by client id. Clients
 * with no recorded use are absent.
 */
export async function getUserClientsLastUsed(userId: string): Promise<Map<string, Date>> {
  const rows = await db
    .select({
      clientId: oauthTokenGrants.clientId,
      lastUsedAt: max(oauthTokenGrants.lastUsedAt),
    })
    .from(oauthTokenGrants)
    .where(and(eq(oauthTokenGrants.userId, userId), isNotNull(oauthTokenGrants.lastUsedAt)))
    .groupBy(oauthTokenGrants.clientId);

  const lastUsed = new Map<string, Date>();
  for (const row of rows) {
    if (row.lastUsedAt) {
      lastUsed.set(row.clientId, row.lastUsedAt);
    }
  }
  return lastUsed;
}

/**
 * Revokes the user's consent for a client: deleting the consent grant deletes
 * every token grant under it, and with them every token. An unredeemed
 * authorization code is worthless without it (`exchangeAuthorizationCode`).
 *
 * Returns false if the user has no active grant for the client.
 */
export async function revokeUserConsentGrant(userId: string, clientId: string): Promise<boolean> {
  const deleted = await db
    .delete(oauthConsentGrants)
    .where(and(eq(oauthConsentGrants.userId, userId), eq(oauthConsentGrants.clientId, clientId)))
    .returning({ id: oauthConsentGrants.id });

  if (deleted.length === 0) {
    return false;
  }

  logger.info("User revoked OAuth consent grant", { component: "oauth", userId, clientId });
  return true;
}

/**
 * Deletes every token grant a user holds for one client, and with them every
 * token.
 */
export async function revokeUserClientTokens(
  userId: string,
  clientId: string,
  executor: DbOrTx = db
): Promise<void> {
  await deleteTokenGrants(
    and(eq(oauthTokenGrants.userId, userId), eq(oauthTokenGrants.clientId, clientId))!,
    executor
  );
}
