/**
 * Lion Reader API calls shared by the popup and the background worker.
 */

import { createConnectUrl, getApiCredentials, hasServerPermission } from "./constants.js";

/**
 * Errors the server returns when saving a Google Doc needs the user to sign in
 * with Google or grant Docs access. The server's /save page walks them through
 * it. NEEDS_GOOGLE_SIGNIN and NEEDS_GOOGLE_REAUTH come back as 401s, so they
 * must be matched before a 401 is treated as an expired API token.
 */
const GOOGLE_PERMISSION_ERRORS = new Set([
  "NEEDS_DOCS_PERMISSION",
  "NEEDS_GOOGLE_SIGNIN",
  "NEEDS_GOOGLE_REAUTH",
]);

/**
 * Open the server's connect page for a new token. The background worker
 * picks the token up from the callback page and then makes `pendingSave`.
 */
async function openConnectPage(serverUrl, pendingSave) {
  await chrome.tabs.create({ url: await createConnectUrl(serverUrl, pendingSave) });
}

/**
 * Open the server's /save page for `url`, which asks for Google permission
 * and then saves it with the signed-in session.
 */
async function openSavePage(serverUrl, url) {
  await chrome.tabs.create({ url: `${serverUrl}/save?url=${encodeURIComponent(url)}` });
}

/**
 * Save an article to `serverUrl` using Bearer token auth.
 */
async function saveArticle(serverUrl, url, title, token) {
  const apiUrl = `${serverUrl}/api/v1/saved`;

  const body = { url };
  if (title) body.title = title;

  const response = await fetch(apiUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    const errorMessage = data.message || `HTTP ${response.status}`;

    if (GOOGLE_PERMISSION_ERRORS.has(errorMessage)) {
      throw new Error(errorMessage);
    }

    if (response.status === 401) {
      // Token expired or revoked
      await chrome.storage.sync.remove("apiCredentials");
      throw new Error("TOKEN_EXPIRED");
    }

    throw new Error(errorMessage);
  }

  return await response.json();
}

/**
 * Save `url` to the configured server with the stored token. Returns the saved
 * article, or null if it handed off instead: to the options page when the
 * server's host permission is missing, to the connect page when there is no
 * token or it has expired (the save is retried from `tabId` once connected),
 * or to the /save page when Google permission is needed.
 */
export async function saveOrSignIn(url, title, tabId) {
  const { serverUrl, token } = await getApiCredentials();
  if (!(await hasServerPermission(serverUrl))) {
    await chrome.runtime.openOptionsPage();
    return null;
  }

  if (!token) {
    await openConnectPage(serverUrl, { url, title, tabId });
    return null;
  }

  try {
    return await saveArticle(serverUrl, url, title, token);
  } catch (err) {
    if (err.message === "TOKEN_EXPIRED") {
      await openConnectPage(serverUrl, { url, title, tabId });
      return null;
    }
    if (GOOGLE_PERMISSION_ERRORS.has(err.message)) {
      await openSavePage(serverUrl, url);
      return null;
    }
    throw err;
  }
}
