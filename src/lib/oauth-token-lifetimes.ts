/**
 * How long an OAuth refresh token lasts. An authorization, and the last-used
 * time recorded on it, outlives its last use by at least this long, so
 * Settings can say an app with no recorded use hasn't been used in that long.
 */
export const OAUTH_REFRESH_TOKEN_LIFETIME_DAYS = 30;
