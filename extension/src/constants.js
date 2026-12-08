/**
 * Shared constants and storage helpers for the Lion Reader browser extension.
 */

/**
 * Default server URL used when no custom URL is configured.
 */
export const DEFAULT_SERVER_URL = "https://lionreader.com";

/**
 * The configured server and the token it issued, or a null token if we have
 * none for this server, so a save never sends one server's token to another.
 * The token and its origin share one sync key because sync resolves conflicts
 * per key.
 */
export async function getApiCredentials() {
  const { serverUrl, apiCredentials } = await chrome.storage.sync.get([
    "serverUrl",
    "apiCredentials",
  ]);
  const server = serverUrl || DEFAULT_SERVER_URL;
  const token = apiCredentials?.origin === new URL(server).origin ? apiCredentials.token : null;
  return { serverUrl: server, token };
}

/**
 * How long a sign-in started by the extension may take before its callback is
 * rejected; long enough to log in.
 */
const AUTH_STATE_TTL_MS = 30 * 60 * 1000;

/**
 * Pending sign-in states each get their own session key, so concurrent saves
 * don't overwrite each other's.
 */
const AUTH_STATE_KEY_PREFIX = "authState:";

/**
 * URL of the page on `serverUrl` where the user connects the extension, which
 * hands it a new token. Records a one-time state the callback must echo, so a
 * link to the callback page with someone else's token can't sign the
 * extension in, along with `pendingSave` (`{ url, title, tabId }`), the save
 * to make once it has the token. The page never sees what's being saved.
 */
export async function createConnectUrl(serverUrl, pendingSave) {
  const now = Date.now();
  const session = await chrome.storage.session.get(null);
  const expired = Object.keys(session).filter(
    (key) => key.startsWith(AUTH_STATE_KEY_PREFIX) && session[key].expiresAt <= now
  );
  await chrome.storage.session.remove(expired);

  const state = crypto.randomUUID();
  await chrome.storage.session.set({
    [AUTH_STATE_KEY_PREFIX + state]: {
      origin: new URL(serverUrl).origin,
      expiresAt: now + AUTH_STATE_TTL_MS,
      pendingSave,
    },
  });

  return `${serverUrl}/extension/connect?state=${encodeURIComponent(state)}`;
}

/** States consumed by this service worker, so each is honoured at most once. */
const claimedStates = new Set();

/**
 * Consume the pending sign-in `state`. Returns its pending save (see
 * `createConnectUrl`) if this extension started it for `origin` and it hasn't
 * expired, or null if the callback must be ignored.
 */
export async function consumeAuthState(state, origin) {
  const key = AUTH_STATE_KEY_PREFIX + state;
  const { [key]: entry } = await chrome.storage.session.get(key);
  if (!entry || claimedStates.has(key)) {
    return null;
  }
  // Claimed synchronously, before the remove's await, so a second callback
  // for the same state (a quick reload) can't also make the pending save.
  claimedStates.add(key);
  await chrome.storage.session.remove(key);
  return entry.origin === origin && entry.expiresAt > Date.now() ? entry.pendingSave : null;
}

/**
 * Loopback hosts, which may use plain http since their traffic never leaves
 * the machine. Must match the http entries in manifest.json's
 * optional_host_permissions.
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1"]);

/**
 * Whether `serverUrl` may be used as a server: https, or http on a loopback
 * host, so the API token is never sent unencrypted over the network.
 */
export function isAllowedServerUrl(serverUrl) {
  let url;
  try {
    url = new URL(serverUrl);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
  );
}

/**
 * Host permission pattern covering `serverUrl`'s host. Without the port, which
 * Firefox match patterns don't support.
 */
export function serverHostPattern(serverUrl) {
  const { protocol, hostname } = new URL(serverUrl);
  return `${protocol}//${hostname}/*`;
}

/**
 * Whether the extension may talk to `serverUrl`. A self-hosted server
 * is an optional host permission the options page requests, and permissions
 * don't sync between browsers the way the server URL does.
 */
export async function hasServerPermission(serverUrl) {
  if (!isAllowedServerUrl(serverUrl)) {
    return false;
  }
  return chrome.permissions.contains({ origins: [serverHostPattern(serverUrl)] });
}
