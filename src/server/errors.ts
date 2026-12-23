/**
 * App errors, thrown by services and every API surface. They're TRPCErrors
 * because tRPC's envelope is our error format (docs/DESIGN.md, "API Design");
 * the compat APIs convert client errors to their own (`withClientErrors`).
 */

import * as Sentry from "@sentry/nextjs";
import { APP_UPDATE_REQUIRED, URL_IS_FEED } from "@/lib/app-error-codes";
import { logger } from "@/lib/logger";
import { formatWait } from "@/lib/format";
import { TRPCError } from "@trpc/server";
import { getHTTPStatusCodeFromError } from "@trpc/server/http";

/**
 * Maps our application error codes to tRPC error codes (and thus HTTP statuses).
 */
const errorCodeToTRPCCode = {
  INVALID_CREDENTIALS: "UNAUTHORIZED",
  ADMIN_UNAUTHORIZED: "UNAUTHORIZED",
  SIGNUP_CONFIRMATION_REQUIRED: "FORBIDDEN",
  [APP_UPDATE_REQUIRED]: "FORBIDDEN",
  ADMIN_SECRET_NOT_CONFIGURED: "FORBIDDEN",
  NOT_FOUND: "NOT_FOUND",
  ENTRY_NOT_FOUND: "NOT_FOUND",
  SUBSCRIPTION_NOT_FOUND: "NOT_FOUND",
  TAG_NOT_FOUND: "NOT_FOUND",
  SAVED_ARTICLE_NOT_FOUND: "NOT_FOUND",
  INGEST_ADDRESS_NOT_FOUND: "NOT_FOUND",
  BLOCKED_SENDER_NOT_FOUND: "NOT_FOUND",
  TOKEN_NOT_FOUND: "NOT_FOUND",
  VALIDATION_ERROR: "BAD_REQUEST",
  [URL_IS_FEED]: "BAD_REQUEST",
  EMAIL_ALREADY_EXISTS: "BAD_REQUEST",
  OAUTH_PROVIDER_NOT_CONFIGURED: "BAD_REQUEST",
  OAUTH_CALLBACK_FAILED: "BAD_REQUEST",
  INVITE_REQUIRED: "BAD_REQUEST",
  INVITE_INVALID: "BAD_REQUEST",
  INVITE_EXPIRED: "BAD_REQUEST",
  INVITE_ALREADY_USED: "BAD_REQUEST",
  MAX_INGEST_ADDRESSES_REACHED: "BAD_REQUEST",
  NEWSLETTERS_NOT_CONFIGURED: "PRECONDITION_FAILED",
  EBOOKS_NOT_CONFIGURED: "PRECONDITION_FAILED",
  SIGNUP_PROVIDER_NOT_ALLOWED: "FORBIDDEN",
  OAUTH_ALREADY_LINKED: "CONFLICT",
  TAG_NAME_TAKEN: "CONFLICT",
  COLLECTION_NAME_TAKEN: "CONFLICT",
  CANNOT_UNLINK_ONLY_AUTH: "BAD_REQUEST",
  INTERNAL_ERROR: "INTERNAL_SERVER_ERROR",
  SESSION_REVOKE_FAILED: "INTERNAL_SERVER_ERROR",
  FEED_FETCH_ERROR: "INTERNAL_SERVER_ERROR",
  // A failed fetch of a user-provided URL (404, DNS failure, connection reset,
  // …) is a client/input error, not a server bug — the user gave us a URL we
  // can't retrieve. Classify as 4xx so it isn't reported to Sentry (the timing
  // middleware only exempts client codes) and callers get a proper client error.
  SAVED_ARTICLE_FETCH_ERROR: "BAD_REQUEST",
  // A user-provided URL that isn't a feed: the 400 subscribing by URL (tRPC,
  // REST, Google Reader quickadd) answers, which preview shares.
  PARSE_ERROR: "BAD_REQUEST",
  CONTENT_TOO_LARGE: "BAD_REQUEST",
  MAX_SUBSCRIPTIONS_REACHED: "BAD_REQUEST",
  SITE_BLOCKED: "BAD_GATEWAY",
  STORAGE_FAILED: "BAD_GATEWAY",
  UPSTREAM_RATE_LIMITED: "TOO_MANY_REQUESTS",
  SERVER_BUSY: "TOO_MANY_REQUESTS",
  QUOTA_EXCEEDED: "TOO_MANY_REQUESTS",
  ACCOUNT_EMAIL_RATE_LIMITED: "TOO_MANY_REQUESTS",
  NOT_IN_PLAN: "FORBIDDEN",
  AI_PROVIDER_BUSY: "TOO_MANY_REQUESTS",
  // Only for a call made with the user's own key: their key, credit, or model
  // choice is the problem, not our server.
  AI_PROVIDER_REJECTED: "BAD_REQUEST",
  AI_PROVIDER_KEY_UNREADABLE: "BAD_REQUEST",
  AI_NOT_CONFIGURED: "PRECONDITION_FAILED",
  BILLING_NOT_CONFIGURED: "PRECONDITION_FAILED",
  ALREADY_SUBSCRIBED: "CONFLICT",
  PAYMENT_PENDING: "CONFLICT",
} as const satisfies Record<string, TRPCError["code"]>;

type ErrorCode = keyof typeof errorCodeToTRPCCode;

/**
 * Creates a TRPCError with consistent formatting.
 *
 * @param code - The application error code
 * @param message - Human-readable error message
 * @param details - Optional additional context
 */
function createError(
  code: ErrorCode,
  message: string,
  details?: Record<string, unknown>
): TRPCError {
  const trpcCode = errorCodeToTRPCCode[code];

  return new TRPCError({
    code: trpcCode,
    message,
    cause: details ? { code, details } : { code },
  });
}

/**
 * Convenience functions for common errors
 */
export const errors = {
  invalidCredentials: () => createError("INVALID_CREDENTIALS", "Invalid email or password"),

  signupConfirmationRequired: () =>
    createError(
      "SIGNUP_CONFIRMATION_REQUIRED",
      "You must complete signup before accessing this resource"
    ),

  appUpdateRequired: () =>
    createError(
      APP_UPDATE_REQUIRED,
      "This version of Lion Reader is no longer supported. Update the app to keep syncing."
    ),

  notFound: (resource: string) => createError("NOT_FOUND", `${resource} not found`),

  entryNotFound: () => createError("ENTRY_NOT_FOUND", "Entry not found"),

  subscriptionNotFound: () => createError("SUBSCRIPTION_NOT_FOUND", "Subscription not found"),

  tagNotFound: () => createError("TAG_NOT_FOUND", "Tag not found"),

  tagNameTaken: () => createError("TAG_NAME_TAKEN", "A tag with this name already exists"),

  collectionNameTaken: () =>
    createError("COLLECTION_NAME_TAKEN", "A collection with this name already exists"),

  ingestAddressNotFound: () => createError("INGEST_ADDRESS_NOT_FOUND", "Ingest address not found"),

  blockedSenderNotFound: () => createError("BLOCKED_SENDER_NOT_FOUND", "Blocked sender not found"),

  tokenNotFound: () => createError("TOKEN_NOT_FOUND", "Token not found or already revoked"),

  maxIngestAddressesReached: (limit: number) =>
    createError(
      "MAX_INGEST_ADDRESSES_REACHED",
      `Your plan includes ${limit} newsletter ${limit === 1 ? "address" : "addresses"}`
    ),

  newslettersNotConfigured: () =>
    createError("NEWSLETTERS_NOT_CONFIGURED", "Email newsletters are not set up on this server"),

  ebooksNotConfigured: () =>
    createError(
      "EBOOKS_NOT_CONFIGURED",
      "Importing ebooks needs object storage, which isn't set up on this server"
    ),

  /** Object storage refused a write; `retry` says what trying again does. */
  storageFailed: (retry: string) =>
    createError("STORAGE_FAILED", `Couldn't store the article's images. ${retry}`),

  validation: (message: string, details?: Record<string, unknown>) =>
    createError("VALIDATION_ERROR", message, details),

  /**
   * The URL a caller tried to save is actually a feed, not an article. The
   * message is the code itself (tRPC does not ship the `cause` to clients, so
   * the web share/save UI matches on the message — same pattern as the
   * NEEDS_GOOGLE_* codes) so the PWA can route the user to the Subscribe page
   * instead of failing the save.
   */
  urlIsFeed: (url: string) => createError(URL_IS_FEED, URL_IS_FEED, { url }),

  emailExists: () =>
    createError("EMAIL_ALREADY_EXISTS", "An account with this email already exists"),

  oauthProviderNotConfigured: (provider: string) =>
    createError(
      "OAUTH_PROVIDER_NOT_CONFIGURED",
      `${provider} OAuth is not configured on this server`
    ),

  oauthCallbackFailed: (reason: string) =>
    createError("OAUTH_CALLBACK_FAILED", `OAuth callback failed: ${reason}`),

  oauthAlreadyLinked: (provider: string) =>
    createError("OAUTH_ALREADY_LINKED", `A ${provider} account is already linked to your account`),

  cannotUnlinkOnlyAuth: () =>
    createError(
      "CANNOT_UNLINK_ONLY_AUTH",
      "Cannot unlink this account because it is your only authentication method. Add a password first."
    ),

  sessionRevokeFailed: (change: string) =>
    createError(
      "SESSION_REVOKE_FAILED",
      `${change}, but signing out your other devices failed. Review them under Settings → Security.`
    ),

  internal: (message = "An unexpected error occurred") => createError("INTERNAL_ERROR", message),

  quotaExceeded: (quotaName: string, retryAfterSeconds: number) =>
    createError(
      "QUOTA_EXCEEDED",
      `You've used up your plan's ${quotaName} for now. Try again in ${formatWait(retryAfterSeconds)}.`,
      { retryAfter: retryAfterSeconds }
    ),

  accountEmailRateLimited: (retryAfterSeconds: number) => {
    const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
    return createError(
      "ACCOUNT_EMAIL_RATE_LIMITED",
      `We've sent several emails to this address recently. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`,
      { retryAfter: retryAfterSeconds }
    );
  },

  notInPlan: (quotaName: string) =>
    createError(
      "NOT_IN_PLAN",
      `Your plan doesn't include ${quotaName} on Lion Reader's keys. Add your own API key in Settings to use it.`
    ),

  billingNotConfigured: () =>
    createError("BILLING_NOT_CONFIGURED", "Paid plans aren't available on this server"),

  alreadySubscribed: () =>
    createError(
      "ALREADY_SUBSCRIBED",
      "You already pay for a plan. Change it under Manage billing in Settings."
    ),

  paymentPending: () =>
    createError(
      "PAYMENT_PENDING",
      "Your last payment is still being processed. Check Manage billing in Settings, or try again later."
    ),

  serverBusy: (work: string) =>
    createError("SERVER_BUSY", `Too many ${work} in progress. Please try again shortly.`),

  aiNotConfigured: () =>
    createError(
      "AI_NOT_CONFIGURED",
      "AI summarization is not configured. Add an AI provider API key in Settings to enable it."
    ),

  aiProviderBusy: (provider: string) =>
    createError("AI_PROVIDER_BUSY", `${provider} is busy right now. Please try again shortly.`),

  aiProviderRejected: (provider: string, reason: string) =>
    createError("AI_PROVIDER_REJECTED", `${provider} rejected the request: ${reason}`),

  /** The user's saved key for the provider doesn't decrypt; they have to enter it again. */
  aiProviderKeyUnreadable: (message: string) => createError("AI_PROVIDER_KEY_UNREADABLE", message),

  feedFetchError: (url: string, reason: string) =>
    createError("FEED_FETCH_ERROR", `Failed to fetch feed: ${reason}`, {
      url,
    }),

  /** A URL's content isn't a feed. */
  parseError: () =>
    createError(
      "PARSE_ERROR",
      "Failed to parse feed: this URL isn't a valid RSS, Atom or JSON feed"
    ),

  savedArticleNotFound: () => createError("SAVED_ARTICLE_NOT_FOUND", "Saved article not found"),

  savedArticleFetchError: (url: string, reason: string) =>
    createError("SAVED_ARTICLE_FETCH_ERROR", `Failed to fetch page: ${reason}`, {
      url,
    }),

  siteBlocked: (url: string, status: number) =>
    createError(
      "SITE_BLOCKED",
      "This website blocked the request. Some sites don't allow automated access.",
      {
        url,
        status,
      }
    ),

  upstreamRateLimited: (url: string) =>
    createError(
      "UPSTREAM_RATE_LIMITED",
      "This website is temporarily rate limiting requests. Please try again later.",
      { url }
    ),

  // Signup provider restriction errors
  signupProviderNotAllowed: (provider: string) =>
    createError(
      "SIGNUP_PROVIDER_NOT_ALLOWED",
      `Signup with ${provider} is not allowed on this server. Please use a different sign-in method.`
    ),

  // Invite errors
  inviteRequired: () => createError("INVITE_REQUIRED", "An invite is required to register"),

  inviteInvalid: () => createError("INVITE_INVALID", "Invalid invite token"),

  inviteExpired: () => createError("INVITE_EXPIRED", "Invite token has expired"),

  inviteAlreadyUsed: () => createError("INVITE_ALREADY_USED", "Invite token has already been used"),

  // Usage limit errors
  contentTooLarge: (resource: string, maxBytes: number) =>
    createError(
      "CONTENT_TOO_LARGE",
      `${resource} exceeds the maximum size of ${Math.round(maxBytes / (1024 * 1024))}MB`,
      { maxBytes }
    ),

  /** For content within the byte limits that still costs too much to process. */
  contentTooComplex: (resource: string) =>
    createError("CONTENT_TOO_LARGE", `${resource} is too large or complex to process`),

  maxSubscriptionsReached: (limit: number) =>
    createError(
      "MAX_SUBSCRIPTIONS_REACHED",
      `You have reached the maximum number of subscriptions (${limit})`,
      { limit }
    ),

  // Admin errors
  adminSecretNotConfigured: () =>
    createError("ADMIN_SECRET_NOT_CONFIGURED", "Admin API is not configured on this server"),

  adminUnauthorized: () => createError("ADMIN_UNAUTHORIZED", "Invalid admin secret"),
};

/**
 * Extracts our custom app error code (set by {@link createError} in the
 * TRPCError `cause`) from a thrown value, or `undefined` if it isn't one of ours.
 */
export function getAppErrorCode(error: unknown): string | undefined {
  if (!(error instanceof TRPCError)) return undefined;
  const cause = error.cause;
  return cause && typeof cause === "object" && "code" in cause
    ? (cause as { code: string }).code
    : undefined;
}

/** A quota error's `retryAfter` (seconds), as {@link errors.quotaExceeded} sets it. */
export function getRetryAfterSeconds(error: unknown): number | undefined {
  if (!(error instanceof TRPCError)) return undefined;
  const details = (error.cause as { details?: { retryAfter?: unknown } } | undefined)?.details;
  return typeof details?.retryAfter === "number" ? details.retryAfter : undefined;
}

/**
 * App error codes that represent an **expected** condition — the user's input or
 * an upstream site, not a bug in our server — but which map to a 5xx HTTP status
 * (an honest status to return to the client). E.g. a target site blocking our
 * fetch bot is a normal outcome of saving an arbitrary URL, as is a feed URL the
 * user entered that doesn't answer.
 */
const EXPECTED_CLIENT_ERROR_CODES: ReadonlySet<string> = new Set([
  "SITE_BLOCKED",
  "FEED_FETCH_ERROR",
]);

/**
 * Whether an error is the client's or an upstream site's doing rather than a bug
 * in our server: a 4xx, or one of {@link EXPECTED_CLIENT_ERROR_CODES}. These
 * aren't reported to Sentry.
 */
export function isClientError(error: TRPCError): boolean {
  if (getHTTPStatusCodeFromError(error) < 500) return true;
  const code = getAppErrorCode(error);
  return code !== undefined && EXPECTED_CLIENT_ERROR_CODES.has(code);
}

/**
 * The HTTP status for a client error (`isClientError`) a service threw, or
 * null for anything else. The compat APIs answer these in their own envelope;
 * everything else propagates, so a real bug still reaches Sentry instead of
 * the client's mistake becoming an unhandled 500.
 */
function clientErrorStatus(error: unknown): number | null {
  if (!(error instanceof TRPCError) || !isClientError(error)) return null;
  return getHTTPStatusCodeFromError(error);
}

/** A client error (`clientErrorStatus`) as a compat API answers it. */
export interface ClientErrorReply {
  status: number;
  code: string;
  message: string;
}

/** The reply to a service's client error, or null for anything else. */
export function clientErrorReply(error: unknown): ClientErrorReply | null {
  const status = clientErrorStatus(error);
  if (status === null) return null;
  // An upstream failure's message carries the fetch error's detail (such as
  // what an internal host resolved to), which mustn't reach the client (#1266).
  if (status >= 500)
    return { status: 502, code: "BAD_GATEWAY", message: "Failed to fetch the URL" };
  const { code, message } = error as TRPCError;
  return { status, code, message };
}

/**
 * Wraps a compat API route handler so a service's client error, such as an
 * invalid tag name or the subscription cap, is answered in that API's format
 * (`respond`) instead of an unhandled 500.
 */
export function withClientErrors<Args extends unknown[]>(
  handler: (...args: Args) => Promise<Response>,
  respond: (reply: ClientErrorReply) => Response
): (...args: Args) => Promise<Response> {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (error) {
      const reply = clientErrorReply(error);
      if (reply === null) throw error;
      return respond(reply);
    }
  };
}

const reportedErrors = new WeakSet<TRPCError>();

/**
 * Marks an error its thrower already reported to Sentry (typically with the
 * underlying error, which the TRPCError doesn't carry), so the timing
 * middleware doesn't report it a second time.
 */
export function markReported(error: TRPCError): void {
  reportedErrors.add(error);
}

/**
 * Logs and reports a failed request to Sentry, unless it's a client error
 * (see isClientError) or one its thrower already reported (see markReported).
 * Every API surface reports through this; `context` names the request, never
 * its input, which can carry the user's content or credentials.
 */
export function reportUnexpectedError(
  error: TRPCError,
  logMessage: string,
  context: { tags: Record<string, string>; extra: Record<string, unknown> }
): void {
  if (isClientError(error) || reportedErrors.has(error)) return;

  logger.error(logMessage, { ...context.tags, ...context.extra, error: error.message });
  Sentry.captureException(error, context);
}
