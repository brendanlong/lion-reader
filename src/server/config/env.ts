/**
 * Environment Configuration
 *
 * Centralized access to environment variables with type safety.
 */

import { DEFAULT_MAX_SAVED_ARTICLE_SIZE_BYTES } from "@/lib/upload-limits";
import { isPlanId, type PlanId } from "@/lib/plans";

/**
 * Valid signup provider types.
 * - "email": Email/password signup
 * - "google", "apple", "discord": OAuth providers
 */
export const ALL_SIGNUP_PROVIDERS = ["email", "google", "apple", "discord"] as const;
export type SignupProvider = (typeof ALL_SIGNUP_PROVIDERS)[number];

/**
 * Parse a comma-separated provider list (e.g. "apple,google,email") into known
 * providers. Unknown values are silently dropped and duplicates collapsed (so a
 * value like "google,google" can't produce duplicate React keys downstream).
 * Returns an empty array when the env var is unset or has no recognized providers.
 */
function parseProviderList(raw: string | undefined): SignupProvider[] {
  if (!raw) return [];
  const parsed = raw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is SignupProvider => ALL_SIGNUP_PROVIDERS.includes(s as SignupProvider));
  return Array.from(new Set(parsed));
}

/**
 * Providers permitted to sign up when a valid invite is presented (the master
 * allowlist). Parsed from ALLOWED_SIGNUP_PROVIDERS. Defaults to all providers;
 * a set-but-unrecognized value also falls back to all to avoid accidentally
 * locking everyone out from a typo.
 */
function resolveAllowedSignupProviders(): readonly SignupProvider[] {
  const raw = process.env.ALLOWED_SIGNUP_PROVIDERS;
  if (!raw) return ALL_SIGNUP_PROVIDERS;
  const parsed = parseProviderList(raw);
  return parsed.length > 0 ? parsed : ALL_SIGNUP_PROVIDERS;
}

/**
 * Providers permitted to sign up WITHOUT an invite. Parsed from
 * ALLOWED_PUBLIC_SIGNUP_PROVIDERS. Defaults to empty (fully invite-only) and is
 * always intersected with the master allowlist so it can never widen access
 * beyond ALLOWED_SIGNUP_PROVIDERS.
 */
function resolvePublicSignupProviders(): readonly SignupProvider[] {
  const allowed = resolveAllowedSignupProviders();
  return parseProviderList(process.env.ALLOWED_PUBLIC_SIGNUP_PROVIDERS).filter((p) =>
    allowed.includes(p)
  );
}

/**
 * Signup configuration.
 *
 * Two provider lists govern who may create an account:
 * - ALLOWED_SIGNUP_PROVIDERS: providers allowed with a valid invite (default: all).
 * - ALLOWED_PUBLIC_SIGNUP_PROVIDERS: subset allowed without an invite (default: none).
 *
 * An empty public list means fully invite-only (the previous ALLOW_ALL_SIGNUPS=false
 * behavior); listing every provider publicly is equivalent to the old
 * ALLOW_ALL_SIGNUPS=true. A provider can therefore be public, invite-only, or denied.
 *
 * ALLOWLIST_SECRET protects the admin endpoints used to mint invites.
 *
 * Read lazily via getters so tests can set the env after import.
 */
export const signupConfig = {
  /** Secret for admin API endpoints. If not set, admin endpoints are disabled. */
  get allowlistSecret() {
    return process.env.ALLOWLIST_SECRET;
  },

  /** Providers allowed for new signups when a valid invite is presented. */
  get allowedSignupProviders(): readonly SignupProvider[] {
    return resolveAllowedSignupProviders();
  },

  /** Providers allowed for new signups without an invite (subset of allowedSignupProviders). */
  get publicSignupProviders(): readonly SignupProvider[] {
    return resolvePublicSignupProviders();
  },

  /**
   * When true, this instance restricts EU users: the signup flow requires users
   * to certify they are not located in the European Union (the `notEuAgreedAt`
   * confirmation), and the registration page tells EU users the service is not
   * available to them and points them at self-hosting.
   *
   * Defaults to false so self-hosted instances take on no EU-related obligation
   * unless the operator opts in. Set EU_RESTRICTED=true (the hosted lionreader.com
   * instance does, via fly.toml). Read lazily so tests can set the env after import.
   */
  get euRestricted(): boolean {
    return process.env.EU_RESTRICTED === "true";
  },
};

/**
 * The public-facing app URL: `NEXT_PUBLIC_APP_URL` (a build arg, since the
 * build prerenders the sitemap, robots.txt and metadata with it), else the
 * local dev server, so dev OAuth callbacks and invite links stay local.
 *
 * Read at call time (not cached) so tests can override it per case.
 */
export function readAppUrl(): string {
  return process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
}

/** {@link readAppUrl} at startup. */
export const appUrl = readAppUrl();

/**
 * Security configuration.
 */
export const securityConfig = {
  /**
   * If true, server-side fetches (feed preview/discover, feed fetching, full-content,
   * WebSub) are allowed to reach private/internal IP ranges. Defaults to false, which
   * blocks SSRF to private networks. Intended only for dev/test environments that fetch
   * from localhost. Read lazily so tests can set it after import.
   */
  get allowPrivateNetworkFetch() {
    return process.env.ALLOW_PRIVATE_NETWORK_FETCH === "true";
  },
};

/**
 * Feed fetcher configuration.
 * These values are included in the User-Agent header for feed requests.
 */
export const fetcherConfig = {
  /**
   * Git commit SHA, baked into the image at deploy time. CI passes it as a
   * Docker build arg (flyctl deploy --build-arg GIT_COMMIT_SHA=...) and the
   * Dockerfile stamps it into a real ENV in the final runner layer, so the
   * value lives in the image (robust versioning) without a per-deploy runtime
   * --env, and only busts that trivial final layer. Being a real runtime env
   * var (not a build-time inline), the esbuild-bundled worker/Discord/server
   * processes all read it. See .github/workflows/deploy.yml. Unset in local dev.
   */
  commitSha: process.env.GIT_COMMIT_SHA,
};

/**
 * Build provenance, baked into the image in the final Docker layer (see the
 * Dockerfile's "Build provenance" stamp and .github/workflows/deploy.yml).
 * Surfaced by the /api/health endpoint for convenience. Unset in local dev.
 */
export const buildConfig = {
  /** Git commit SHA of the deployed build (short SHA). */
  commitSha: process.env.GIT_COMMIT_SHA,
  /** ISO-8601 timestamp of when the image was built. */
  buildTime: process.env.BUILD_TIME,
};

/**
 * Outbound email (account verification and password reset), sent through
 * Mailgun. Off unless the domain and key are set; outside production an
 * unsent email is logged instead (`src/server/email/send.ts`).
 */
export const outboundEmailConfig = {
  /** The Mailgun sending domain; mail comes from noreply@ it. */
  get mailgunDomain(): string | undefined {
    return process.env.MAILGUN_DOMAIN || undefined;
  },

  /** A Mailgun sending key for that domain. */
  get mailgunSendingKey(): string | undefined {
    return process.env.MAILGUN_SENDING_KEY || undefined;
  },

  /** Mailgun's API for the domain's region (`https://api.eu.mailgun.net` for EU domains). */
  get mailgunApiBaseUrl(): string {
    return process.env.MAILGUN_API_BASE_URL || "https://api.mailgun.net";
  },
};

/**
 * Cloudflare Turnstile, the CAPTCHA on password signup. Off unless both keys
 * are set.
 */
export function readTurnstileKeys(): { siteKey: string; secretKey: string } | undefined {
  const siteKey = process.env.TURNSTILE_SITE_KEY;
  const secretKey = process.env.TURNSTILE_SECRET_KEY;
  return siteKey && secretKey ? { siteKey, secretKey } : undefined;
}

/**
 * Email ingest (newsletter) configuration. Newsletters are off unless both
 * INGEST_EMAIL_DOMAIN and MAILGUN_WEBHOOK_SIGNING_KEY are set: there is no
 * default domain, since addresses on someone else's domain never reach us.
 */
export const ingestConfig = {
  /** Domain for ingest email addresses. Email format: {token}@{domain} */
  get emailDomain(): string | undefined {
    return process.env.INGEST_EMAIL_DOMAIN || undefined;
  },

  /**
   * Mailgun webhook signing key for HMAC signature verification.
   * Find this in Mailgun dashboard: Sending -> Webhooks -> Webhook signing key.
   */
  get mailgunWebhookSigningKey(): string | undefined {
    return process.env.MAILGUN_WEBHOOK_SIGNING_KEY || undefined;
  },

  /** The ingest domain when newsletters are enabled, undefined when they're off. */
  get enabledDomain(): string | undefined {
    return this.mailgunWebhookSigningKey ? this.emailDomain : undefined;
  },
};

/**
 * Paid plans through Stripe (`services/billing.ts`). Billing is on only when
 * both keys are set; without them nobody can buy a plan, which suits a
 * self-hosted instance.
 */
export const billingConfig = {
  /** A secret or restricted Stripe API key. */
  get secretKey(): string | undefined {
    return process.env.STRIPE_SECRET_KEY || undefined;
  },

  /** The signing secret of the webhook endpoint at `/api/webhooks/stripe`. */
  get webhookSecret(): string | undefined {
    return process.env.STRIPE_WEBHOOK_SECRET || undefined;
  },

  /**
   * The customer portal configuration to use, from `terraform output`. Unset,
   * Stripe uses the account's default one.
   */
  get portalConfiguration(): string | undefined {
    return process.env.STRIPE_PORTAL_CONFIGURATION || undefined;
  },

  /** Another Stripe API server, such as stripe-mock (default: Stripe's own). */
  get apiBaseUrl(): string | undefined {
    return process.env.STRIPE_API_BASE_URL || undefined;
  },

  get enabled(): boolean {
    return Boolean(this.secretKey && this.webhookSecret);
  },
};

/**
 * Google API configuration.
 * Service account credentials are used for accessing Google APIs (like Docs API).
 * This is separate from OAuth credentials which are used for user authentication.
 */
export const googleConfig = {
  /**
   * Google Service Account credentials for accessing public Google Docs.
   * The Google Docs API requires OAuth2 tokens (not API keys), so we use a
   * service account to get tokens for server-side access to public documents.
   *
   * Setup:
   * 1. Create a service account at: https://console.cloud.google.com/iam-admin/serviceaccounts
   * 2. Create a JSON key for the service account
   * 3. Enable "Google Docs API" for the project
   * 4. Base64 encode the JSON: cat service-account.json | base64 -w 0
   * 5. Set as GOOGLE_SERVICE_ACCOUNT_JSON environment variable
   *
   * If not set, Google Docs URLs will fall back to HTML scraping.
   */
  serviceAccountJson: process.env.GOOGLE_SERVICE_ACCOUNT_JSON,
};

/**
 * Object Storage Configuration (S3-compatible)
 *
 * Used for storing uploaded images from Google Docs and other sources.
 * Compatible with AWS S3, Fly.io Tigris, and other S3-compatible services.
 *
 * For Fly.io Tigris:
 * 1. Create a bucket: fly storage create
 * 2. The bucket name will be set automatically
 * 3. Set STORAGE_ACCESS_KEY_ID and STORAGE_SECRET_ACCESS_KEY from the output
 * 4. Endpoint will default to Tigris: https://fly.storage.tigris.dev
 *
 * For AWS S3:
 * 1. Create an S3 bucket
 * 2. Create IAM credentials with S3 access
 * 3. Set STORAGE_ACCESS_KEY_ID and STORAGE_SECRET_ACCESS_KEY
 * 4. Set STORAGE_ENDPOINT to your S3 region endpoint (optional for AWS)
 */
/**
 * GitHub API configuration.
 * Optional token improves rate limits from 60/hour to 5,000/hour.
 */
export const githubConfig = {
  /**
   * GitHub API token for improved rate limits (optional).
   *
   * Without token: 60 requests/hour
   * With token: 5,000 requests/hour
   *
   * Create a fine-grained token at: https://github.com/settings/tokens?type=beta
   * No permissions/scopes needed for public repos and gists.
   *
   * If not set, the GitHub plugin will still work but with lower rate limits.
   */
  apiToken: process.env.GITHUB_API_TOKEN,
};

function parseFingerprints(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The release Android app's package. The debug app's adds a suffix. */
export const APP_PACKAGE = "com.lionreader.app";
export const DEBUG_APP_PACKAGE = `${APP_PACKAGE}.debug`;

/**
 * Native Android app builds, keyed by package: the release app and a separate
 * debug app that installs alongside it. Each package's signing-certificate
 * fingerprints (comma-separated SHA-256, `AA:BB:...`) are published in
 * `/.well-known/assetlinks.json`, which verifies the app's claim on the OAuth
 * redirect URL (an Android App Link); a package with none isn't published, and
 * its sign-in can't finish.
 *
 * Every listed key can receive sign-in redirects — it can act as the app — so
 * list only keys you control: for the debug app a private dev keystore, never
 * Android's default debug key (its password is public).
 */
export const androidAppConfig = {
  get packages(): Array<{ packageName: string; certSha256Fingerprints: string[] }> {
    return [
      {
        packageName: APP_PACKAGE,
        certSha256Fingerprints: parseFingerprints(process.env.ANDROID_APP_CERT_SHA256),
      },
      {
        packageName: DEBUG_APP_PACKAGE,
        certSha256Fingerprints: parseFingerprints(process.env.ANDROID_DEBUG_APP_CERT_SHA256),
      },
    ].filter((app) => app.certSha256Fingerprints.length > 0);
  },
};

/**
 * Announcement feed configuration.
 * New users are auto-subscribed to this feed on signup.
 * Set to empty string to disable auto-subscription.
 */
export const announcementFeedConfig = {
  /** URL of the announcement feed. Set to empty string to disable. */
  url: process.env.ANNOUNCEMENT_FEED_URL ?? "https://announcements.lionreader.com/feed.xml",
};

/**
 * Feed fetch health monitoring configuration.
 * The monitor_feed_health job alerts when no feed has fetched successfully
 * within the threshold. See src/server/feed/health.ts.
 */
export const feedHealthConfig = {
  /**
   * Maximum age (minutes) of the most recent successful feed fetch before the
   * instance is considered unhealthy (default: 120). In steady state feeds are
   * polled at least hourly, so going this long with zero successes anywhere
   * means fetching is broken globally.
   */
  // Trailing `|| 120` guards against a non-numeric env value: parseInt would
  // return NaN, and `ageMs > NaN` is always false, silently reporting the
  // monitor as healthy forever — the exact failure this check exists to catch.
  maxSuccessAgeMinutes:
    parseInt(process.env.FEED_HEALTH_MAX_SUCCESS_AGE_MINUTES || "120", 10) || 120,

  /**
   * Optional dead-man's-switch heartbeat URL (e.g. a healthchecks.io check).
   * Pinged on every health-check run: GET when healthy, GET {url}/fail when
   * unhealthy. The external service alerts on /fail pings and on missing
   * pings, which covers failure modes the worker can't self-report (process
   * dead, machine gone, database unreachable).
   */
  heartbeatUrl: process.env.FEED_HEALTH_HEARTBEAT_URL,
};

/**
 * Reads a setting that must be a positive integer, throwing at startup on
 * anything else rather than running with a limit that silently doesn't hold.
 */
function positiveIntegerFromEnv(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return defaultValue;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function defaultPlanFromEnv(): PlanId {
  const raw = process.env.DEFAULT_PLAN;
  if (raw === undefined || raw === "") return "unlimited";
  if (!isPlanId(raw)) {
    throw new Error(`DEFAULT_PLAN must be a known plan, got ${JSON.stringify(raw)}`);
  }
  return raw;
}

export const planConfig = {
  /**
   * The plan new accounts get (`DEFAULT_PLAN`, default `unlimited`). An unknown
   * value fails startup rather than granting some other plan.
   */
  defaultPlan: defaultPlanFromEnv(),
};

/**
 * Usage limits configuration.
 * These limits protect against abuse and prevent OOM from oversized content.
 * All limits are configurable via environment variables.
 */
export const usageLimitsConfig = {
  /** Maximum feed response size in bytes (default: 10MB). Checked during streaming to avoid OOM. */
  maxFeedSizeBytes: positiveIntegerFromEnv("MAX_FEED_SIZE_BYTES", 10 * 1024 * 1024),

  /**
   * Maximum number of entries kept from a single feed (default: 100). The
   * parsers keep the first ones, since feeds list their newest entries first.
   */
  maxFeedEntries: positiveIntegerFromEnv("MAX_FEED_ENTRIES", 100),

  /**
   * Maximum saved article page size in bytes, which also caps uploads (default:
   * {@link DEFAULT_MAX_SAVED_ARTICLE_SIZE_BYTES}).
   */
  maxSavedArticleSizeBytes: positiveIntegerFromEnv(
    "MAX_SAVED_ARTICLE_SIZE_BYTES",
    DEFAULT_MAX_SAVED_ARTICLE_SIZE_BYTES
  ),

  /** Maximum email content size in bytes (default: 2MB). Emails larger than this are rejected. */
  maxEmailSizeBytes: positiveIntegerFromEnv("MAX_EMAIL_SIZE_BYTES", 2 * 1024 * 1024),

  /**
   * Heap cap, in MB, for the worker thread that converts `.docx` files. A
   * process on a smaller VM can lower it; `src/server/file/docx-to-html.ts`
   * says what it bounds.
   */
  docxWorkerMaxHeapMb: positiveIntegerFromEnv("DOCX_WORKER_MAX_HEAP_MB", 64),

  /**
   * Heap cap, in MB, for the child process that converts `.pdf` files
   * (`src/server/file/pdf-to-markdown.ts`).
   */
  pdfConverterMaxMemoryMb: positiveIntegerFromEnv("PDF_CONVERTER_MAX_MEMORY_MB", 128),
};

export const storageConfig = {
  /** S3 bucket name for storing images */
  bucket: process.env.STORAGE_BUCKET,

  /**
   * Private bucket for content we keep but never serve (the archive functions in `src/server/storage/s3.ts`).
   * Unset, that content is discarded. Must not be publicly readable.
   */
  archiveBucket: process.env.STORAGE_ARCHIVE_BUCKET,

  /** AWS access key ID or Tigris access key */
  accessKeyId: process.env.STORAGE_ACCESS_KEY_ID,

  /** AWS secret access key or Tigris secret key */
  secretAccessKey: process.env.STORAGE_SECRET_ACCESS_KEY,

  /**
   * S3-compatible endpoint URL.
   * For Tigris: https://fly.storage.tigris.dev
   * For AWS S3: leave empty or use regional endpoint
   */
  endpoint: process.env.STORAGE_ENDPOINT,

  /** AWS region (default: auto for Tigris) */
  region: process.env.STORAGE_REGION || "auto",

  /**
   * Public URL base for accessing stored objects.
   * For Tigris: https://{bucket}.fly.storage.tigris.dev
   * For AWS S3: https://{bucket}.s3.{region}.amazonaws.com
   * If not set, uses the default bucket URL pattern.
   */
  publicUrlBase: process.env.STORAGE_PUBLIC_URL_BASE,
};

/**
 * The search service (`native/search`). Search is off unless both are set.
 * Read lazily so tests can set the env after import.
 */
export const searchServiceConfig = {
  /** Its base URL, e.g. `http://lion-reader-search.internal:7700`. */
  get url() {
    return process.env.SEARCH_SERVICE_URL || undefined;
  },
  /** The bearer token the service requires (`SEARCH_SERVICE_TOKEN` on both apps). */
  get token() {
    return process.env.SEARCH_SERVICE_TOKEN || undefined;
  },
};
