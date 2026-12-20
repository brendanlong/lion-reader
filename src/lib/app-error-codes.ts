/**
 * App error codes that clients act on, shared by the server's errors and the
 * web UI, and written into the native app's `ServerConstants.kt`.
 */

/**
 * A link to save is a feed (`errors.urlIsFeed`). It's that error's message too,
 * since tRPC doesn't send the error's cause to the web.
 */
export const URL_IS_FEED = "URL_IS_FEED";
