/**
 * Shared server-side Sentry initialization.
 *
 * Used by every server-side process:
 * - Next.js app server: via sentry.server.config.ts / sentry.edge.config.ts,
 *   loaded from src/instrumentation.ts
 * - Background worker and Discord bot: runProcess (src/server/process.ts)
 */

import * as Sentry from "@sentry/nextjs";
import type { ErrorEvent } from "@sentry/nextjs";
import { SENTRY_DATA_COLLECTION } from "@/lib/sentry/data-collection";

// The Google Reader auth token, which some clients pass as `T` in the URL.
// Matched case-sensitively, so it can't go in `urlQueryParams.deny` (a
// case-insensitive substring match): the lowercase `t` param carries
// non-secret tag names (disable-tag) and feed titles (subscription/edit) that
// should stay visible for debugging.
const GOOGLE_READER_TOKEN_PARAM = /((?:^|[?&])T=)[^&#]*/g;

/** Redacts the Google Reader `T` token from an event's captured request URL and query string, in place. */
function redactGoogleReaderToken(event: ErrorEvent): void {
  const request = event.request;
  if (!request) return;

  const redact = (value: string): string =>
    value.replace(GOOGLE_READER_TOKEN_PARAM, "$1[Filtered]");
  if (typeof request.url === "string") {
    request.url = redact(request.url);
  }
  if (typeof request.query_string === "string") {
    request.query_string = redact(request.query_string);
  }
}

// Span attributes carrying a caller IP. Sentry's HTTP server instrumentation
// sets `client.address` from `x-forwarded-for` and `network.peer.address` from
// the socket, and the project's "Prevent Storing of IP Addresses" setting only
// covers `user.ip_address`. `dataCollection.userInfo: false` is meant to stop
// them too; this is the backstop if an SDK change ever lets one through.
//
// `network.local.address` is deliberately kept: that is our own machine's
// address, not a user's, and it is useful for telling instances apart.
const IP_SPAN_ATTRIBUTES = ["client.address", "network.peer.address"];

type SentryOptions = NonNullable<Parameters<typeof Sentry.init>[0]>;
type StreamedSpan = Parameters<NonNullable<SentryOptions["beforeSendSpan"]>>[0];

/** Removes caller-IP attributes from a span, in place. */
function stripIpSpanAttributes(span: StreamedSpan): StreamedSpan {
  for (const key of IP_SPAN_ATTRIBUTES) {
    delete span.attributes[key];
  }
  return span;
}

/**
 * Initializes Sentry if SENTRY_DSN is set. Safe to call more than once
 * (subsequent calls re-init the same client) and a no-op without a DSN.
 */
export function initSentry(): void {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) {
    return;
  }
  Sentry.init(serverSentryOptions(dsn));
}

export function serverSentryOptions(dsn: string): SentryOptions {
  return {
    dsn,

    // Adjust this value in production, or use tracesSampler for greater control
    tracesSampleRate: process.env.NODE_ENV === "production" ? 0.1 : 1.0,

    // Setting this option to true will print useful information to the console while you're setting up Sentry.
    debug: false,

    // Environment tag for filtering
    environment: process.env.NODE_ENV,

    // Only send errors from production
    enabled: process.env.NODE_ENV === "production",

    // Configure which errors to ignore
    beforeSend(event, hint) {
      const error = hint.originalException;

      // Don't report 4xx client errors (these are expected)
      if (error instanceof Error) {
        const errorMessage = error.message.toLowerCase();
        if (
          errorMessage.includes("unauthorized") ||
          errorMessage.includes("not found") ||
          errorMessage.includes("bad request") ||
          errorMessage.includes("forbidden")
        ) {
          return null;
        }
      }

      redactGoogleReaderToken(event);

      return event;
    },

    // Called for every span, root and child, as it finishes.
    beforeSendSpan: stripIpSpanAttributes,

    dataCollection: SENTRY_DATA_COLLECTION,

    // Ignore common expected errors
    ignoreErrors: [
      // Connection errors during health checks
      "ECONNREFUSED",
      // Redis connection errors during shutdown
      "Connection is closed",
    ],
  };
}
