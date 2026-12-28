/**
 * Users Router
 *
 * Handles user profile and session management.
 */

import { z } from "zod";
import { eq, and, isNull, gt, desc } from "drizzle-orm";

import {
  createTRPCRouter,
  confirmedProtectedProcedure as protectedProcedure,
  expensiveProtectedProcedure,
  expensiveConfirmedProtectedProcedure,
  consumePasswordAttempt,
} from "../trpc";
import { errors } from "@/server/errors";
import { sessions, users, oauthAccounts, type User } from "@/server/db/schema";
import { revokeUserSession, revokeOtherUserSessionsOrReport } from "@/server/auth/session";
import { clearSessionCookie } from "@/server/auth/session-cookie";
import { OAUTH_SCOPES } from "@/server/oauth/utils";
import { hashPassword, passwordSchema, verifyUserPassword } from "@/server/auth/password";
import { isEncryptionConfigured } from "@/lib/encryption";
import { USER_KEY_PROVIDERS, type UserKeyProvider } from "@/lib/ai/providers";
import { deleteUser } from "@/server/services/users";
import { isSummarizationAvailable } from "@/server/services/summarization";
import {
  MAX_SUMMARIZATION_MAX_WORDS,
  MAX_SUMMARIZATION_PROMPT_LENGTH,
} from "@/lib/summarization/constants";
import { listSpeechModels } from "@/server/services/speech";
import { getPlanUsage } from "@/server/services/plans";
import { getUserAiPlanAccess } from "@/server/services/user-api-keys";
import { PLAN_IDS, PLAN_QUOTAS } from "@/lib/plans";
import {
  getApiKeyProviders,
  getUnreadableApiKeyProviders,
  setUserApiKeys,
} from "@/server/services/user-api-keys";
import { replaceUserPassword } from "@/server/services/account-credentials";

// ============================================================================
// Schemas
// ============================================================================

/**
 * Session output schema - what we return for a session
 */
const sessionOutputSchema = z.object({
  id: z.string(),
  /** A Google Reader API app signed in through ClientLogin, rather than a browser. */
  isGoogleReaderApp: z.boolean(),
  userAgent: z.string().nullable(),
  ipAddress: z.string().nullable(),
  createdAt: z.date(),
  lastActiveAt: z.date(),
  expiresAt: z.date(),
  isCurrent: z.boolean(),
});

/**
 * User preferences output schema. Never exposes raw API keys — only whether
 * they are set.
 */
const preferencesOutputSchema = z.object({
  showSpam: z.boolean(),
  canConfigureApiKeys: z.boolean(),
  /** The providers the user has set their own API key for. */
  apiKeyProviders: z.array(z.enum(USER_KEY_PROVIDERS)),
  /** Those of them whose saved key can't be read, and has to be entered again. */
  unreadableApiKeyProviders: z.array(z.enum(USER_KEY_PROVIDERS)),
  summarizationModel: z.string().nullable(),
  summarizationMaxWords: z.number().nullable(),
  summarizationPrompt: z.string().nullable(),
});

/** The preference columns `users` stores; the rest are derived per request. */
const storedPreferenceFields = {
  showSpam: users.showSpam,
  summarizationModel: users.summarizationModel,
  summarizationMaxWords: users.summarizationMaxWords,
  summarizationPrompt: users.summarizationPrompt,
};

type StoredPreferences = { [K in keyof typeof storedPreferenceFields]: User[K] };

async function preferencesOutput(
  userId: string,
  stored: StoredPreferences
): Promise<z.infer<typeof preferencesOutputSchema>> {
  const [apiKeyProviders, unreadableApiKeyProviders] = await Promise.all([
    getApiKeyProviders(userId),
    getUnreadableApiKeyProviders(userId),
  ]);
  return {
    showSpam: stored.showSpam,
    canConfigureApiKeys: isEncryptionConfigured(),
    apiKeyProviders,
    unreadableApiKeyProviders,
    summarizationModel: stored.summarizationModel,
    summarizationMaxWords: stored.summarizationMaxWords,
    summarizationPrompt: stored.summarizationPrompt,
  };
}

// ============================================================================
// Router
// ============================================================================

export const usersRouter = createTRPCRouter({
  /**
   * List active sessions for the current user.
   *
   * Returns all non-revoked, non-expired sessions for the authenticated user.
   * Sessions are ordered by last active time (most recent first).
   */
  "me.sessions": protectedProcedure
    .meta({
      openapi: {
        method: "GET",
        path: "/users/me/sessions",
        tags: ["Users"],
        summary: "List active sessions",
      },
    })
    .input(z.object({}).optional())
    .output(
      z.object({
        sessions: z.array(sessionOutputSchema),
      })
    )
    .query(async ({ ctx }) => {
      const userId = ctx.session.user.id;
      const currentSessionId = ctx.session.session.id;

      // Get all active sessions for this user
      const activeSessions = await ctx.db
        .select({
          id: sessions.id,
          scopes: sessions.scopes,
          userAgent: sessions.userAgent,
          ipAddress: sessions.ipAddress,
          createdAt: sessions.createdAt,
          lastActiveAt: sessions.lastActiveAt,
          expiresAt: sessions.expiresAt,
        })
        .from(sessions)
        .where(
          and(
            eq(sessions.userId, userId),
            isNull(sessions.revokedAt),
            gt(sessions.expiresAt, new Date())
          )
        )
        .orderBy(desc(sessions.lastActiveAt));

      return {
        sessions: activeSessions.map(({ scopes, ...session }) => ({
          ...session,
          isGoogleReaderApp: scopes?.includes(OAUTH_SCOPES.READER_FULL_ACCESS) ?? false,
          isCurrent: session.id === currentSessionId,
        })),
      };
    }),

  /**
   * Revoke a specific session.
   *
   * Revokes a session by its ID. The session must belong to the current user.
   * Cannot revoke the current session (use logout instead).
   */
  "me.revokeSession": protectedProcedure
    .meta({
      openapi: {
        method: "DELETE",
        path: "/users/me/sessions/{sessionId}",
        tags: ["Users"],
        summary: "Revoke a session",
      },
    })
    .input(
      z.object({
        sessionId: z.string().uuid("Invalid session ID"),
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const currentSessionId = ctx.session.session.id;
      const { sessionId } = input;

      // Don't allow revoking the current session - use logout instead
      if (sessionId === currentSessionId) {
        throw errors.validation("Cannot revoke current session. Use logout instead.");
      }

      if (!(await revokeUserSession(userId, sessionId))) {
        throw errors.notFound("Session");
      }

      return { success: true };
    }),

  /**
   * Set password for an OAuth-only account.
   *
   * Only works if the user doesn't already have a password set.
   * This allows OAuth users to add password-based login to their account.
   */
  "me.setPassword": expensiveConfirmedProtectedProcedure
    .meta({
      openapi: {
        method: "POST",
        path: "/users/me/set-password",
        tags: ["Users"],
        summary: "Set password for OAuth account",
      },
    })
    .input(
      z.object({
        newPassword: passwordSchema(),
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const currentSessionId = ctx.session.session.id;
      const { newPassword } = input;

      const passwordHash = await hashPassword(newPassword);

      const updated = await ctx.db.transaction((tx) =>
        replaceUserPassword(tx, userId, passwordHash, { onlyIfUnset: true })
      );

      if (!updated) {
        throw errors.validation("Account already has a password. Use change password instead.");
      }

      // Adding a credential is a credential change: an OAuth-only user securing a
      // possibly-compromised account expects it to take effect everywhere, so
      // revoke every other session just as a password change does.
      await revokeOtherUserSessionsOrReport(userId, currentSessionId, "Password set");

      return { success: true };
    }),

  /**
   * Change password for the current user.
   *
   * Requires the current password for verification before setting a new one.
   */
  "me.changePassword": expensiveConfirmedProtectedProcedure
    .meta({
      openapi: {
        method: "POST",
        path: "/users/me/change-password",
        tags: ["Users"],
        summary: "Change password",
      },
    })
    .input(
      z.object({
        currentPassword: z.string().min(1, "Current password is required"),
        newPassword: passwordSchema("New password"),
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;
      const currentSessionId = ctx.session.session.id;
      const { currentPassword, newPassword } = input;

      // A password check, so it spends the account's password bucket like a
      // login (SECURITY.md §4), and verifies through the shared helper.
      await consumePasswordAttempt(ctx.session.user.email);
      const current = await verifyUserPassword(ctx.db, userId, currentPassword);
      if (!current.hasPassword) {
        throw errors.validation("Cannot change password for this account");
      }
      if (!current.valid) {
        throw errors.validation("Current password is incorrect");
      }

      const newPasswordHash = await hashPassword(newPassword);

      await ctx.db.transaction((tx) => replaceUserPassword(tx, userId, newPasswordHash));

      // Revoke every other session so a stolen/lingering credential can't survive
      // a password change (common reason for changing it). Keep the current one.
      await revokeOtherUserSessionsOrReport(userId, currentSessionId, "Password changed");

      return { success: true };
    }),

  /**
   * Get linked OAuth accounts for the current user.
   *
   * Returns a list of OAuth providers that are linked to the user's account.
   */
  "me.linkedAccounts": protectedProcedure
    .meta({
      openapi: {
        method: "GET",
        path: "/users/me/linked-accounts",
        tags: ["Users"],
        summary: "Get linked OAuth accounts",
      },
    })
    .input(z.object({}).optional())
    .output(
      z.object({
        accounts: z.array(
          z.object({
            provider: z.enum(["google", "apple", "discord"]),
            linkedAt: z.date(),
          })
        ),
        hasPassword: z.boolean(),
      })
    )
    .query(async ({ ctx }) => {
      const userId = ctx.session.user.id;

      // Get linked OAuth accounts
      const linkedAccounts = await ctx.db
        .select({
          provider: oauthAccounts.provider,
          linkedAt: oauthAccounts.createdAt,
        })
        .from(oauthAccounts)
        .where(eq(oauthAccounts.userId, userId))
        .orderBy(oauthAccounts.createdAt);

      // Check if user has a password
      const user = await ctx.db
        .select({ passwordHash: users.passwordHash })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);

      const hasPassword = !!user[0]?.passwordHash;

      return {
        accounts: linkedAccounts.map((account) => ({
          provider: account.provider as "google" | "apple" | "discord",
          linkedAt: account.linkedAt,
        })),
        hasPassword,
      };
    }),

  /**
   * Get current user preferences.
   *
   * Returns user preferences including spam visibility setting.
   */
  "me.preferences": protectedProcedure
    .meta({
      openapi: {
        method: "GET",
        path: "/users/me/preferences",
        tags: ["Users"],
        summary: "Get user preferences",
      },
    })
    .input(z.object({}).optional())
    .output(preferencesOutputSchema)
    .query(({ ctx }) => preferencesOutput(ctx.session.user.id, ctx.session.user)),

  /**
   * Which AI features work on the server's keys alone, as far as the user's
   * plan allows, for settings to say which ones need the user's own key.
   */
  "me.serverAiFeatures": protectedProcedure
    .output(
      z.object({
        summaries: z.boolean(),
        cloudVoices: z.boolean(),
      })
    )
    .query(async ({ ctx }) => {
      const serverKeysOnly = { plan: await getUserAiPlanAccess(ctx.session.user.id) };
      const [summaries, speech] = await Promise.all([
        isSummarizationAvailable(serverKeysOnly),
        listSpeechModels(serverKeysOnly),
      ]);
      return { summaries, cloudVoices: speech.models.length > 0 };
    }),

  /** The user's plan, its limits (`null` = no limit), and current usage of each. */
  "me.plan": protectedProcedure
    .output(
      z.object({
        plan: z.enum(PLAN_IDS),
        gifted: z.boolean(),
        limits: z.object({
          maxSubscriptions: z.number().nullable(),
          maxIngestAddresses: z.number().nullable(),
          maxCollectionEntries: z.number(),
          serverKeyRouting: z.enum(["cheapest", "fastest"]),
          speechPriority: z.enum(["high", "low"]),
          quotas: z.record(
            z.enum(PLAN_QUOTAS),
            z.union([
              z.object({ burst: z.number(), perDay: z.number() }),
              z.null(),
              z.literal("excluded"),
            ])
          ),
        }),
        serverKeyModels: z.array(z.string()).readonly().nullable(),
        usage: z.object({
          subscriptions: z.number(),
          ingestAddresses: z.number(),
        }),
      })
    )
    .query(({ ctx }) => getPlanUsage(ctx.db, ctx.session.user.id)),

  /**
   * Update user preferences.
   */
  "me.updatePreferences": protectedProcedure
    .meta({
      openapi: {
        method: "PATCH",
        path: "/users/me/preferences",
        tags: ["Users"],
        summary: "Update user preferences",
      },
    })
    .input(
      z.object({
        showSpam: z.boolean().optional(),
        // API keys by provider: empty string clears the key, non-empty sets it
        apiKeys: z
          .partialRecord(z.enum(USER_KEY_PROVIDERS), z.string().trim().max(1000))
          .optional(),
        summarizationModel: z.string().optional(),
        // Summarization settings: null clears (reverts to default)
        summarizationMaxWords: z
          .number()
          .int()
          .min(1)
          .max(MAX_SUMMARIZATION_MAX_WORDS)
          .nullable()
          .optional(),
        summarizationPrompt: z.string().max(MAX_SUMMARIZATION_PROMPT_LENGTH).nullable().optional(),
      })
    )
    .output(preferencesOutputSchema)
    .mutation(async ({ ctx, input }) => {
      const userId = ctx.session.user.id;

      const apiKeys = Object.entries(input.apiKeys ?? {}).filter(
        (entry): entry is [UserKeyProvider, string] => entry[1] !== undefined
      );

      // An empty model name clears it; an omitted field is left as is.
      const stored = await ctx.db.transaction(async (tx) => {
        const [updated] = await tx
          .update(users)
          .set({
            showSpam: input.showSpam,
            summarizationModel:
              input.summarizationModel === undefined ? undefined : input.summarizationModel || null,
            summarizationMaxWords: input.summarizationMaxWords,
            summarizationPrompt: input.summarizationPrompt,
            updatedAt: new Date(),
          })
          .where(eq(users.id, userId))
          .returning(storedPreferenceFields);
        if (!updated) throw errors.notFound("User");
        await setUserApiKeys(tx, userId, apiKeys);
        return updated;
      });

      return preferencesOutput(userId, stored);
    }),

  /**
   * Delete the current user's account.
   *
   * Permanently deletes the user account and all associated data.
   * Requires the user to type "delete" as confirmation.
   * Uses expensive rate limiting to prevent abuse.
   */
  "me.deleteAccount": expensiveProtectedProcedure
    .meta({
      openapi: {
        method: "DELETE",
        path: "/users/me",
        tags: ["Users"],
        summary: "Delete account",
      },
    })
    .input(
      z.object({
        confirmation: z
          .string()
          .refine((val) => val === "delete", "You must type 'delete' to confirm"),
      })
    )
    .output(z.object({ success: z.boolean() }))
    .mutation(async ({ ctx }) => {
      const userId = ctx.session.user.id;

      await deleteUser(ctx.db, userId);

      // Clear the httpOnly session cookie for the browser.
      clearSessionCookie(ctx.resHeaders);

      return { success: true };
    }),
});
