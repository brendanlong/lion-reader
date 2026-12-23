/**
 * App error codes that clients act on, shared by the server's errors and the
 * web UI, and written into the native app's `ServerConstants.kt`.
 */

/**
 * A link to save is a feed (`errors.urlIsFeed`). It's that error's message too,
 * since tRPC doesn't send the error's cause to the web.
 */
export const URL_IS_FEED = "URL_IS_FEED";

/**
 * Saving a private Google Doc needs the user to sign in with Google, grant
 * Docs access, or sign in again. Interactive saves send these as the error's
 * message, which the save pages turn into the matching prompt.
 */
export const NEEDS_GOOGLE_SIGNIN = "NEEDS_GOOGLE_SIGNIN";
export const NEEDS_DOCS_PERMISSION = "NEEDS_DOCS_PERMISSION";
export const NEEDS_GOOGLE_REAUTH = "NEEDS_GOOGLE_REAUTH";

/**
 * The Android app is older than the server serves (`MIN_ANDROID_VERSION_CODE`):
 * the app asks the user to update it.
 */
export const APP_UPDATE_REQUIRED = "APP_UPDATE_REQUIRED";
