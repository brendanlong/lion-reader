/**
 * Background service worker for Lion Reader browser extension.
 *
 * Handles:
 * - Detecting the callback URL after the connect page, then retrying the save
 * - Storing API tokens
 * - Context menu creation and clicks
 * - Keyboard shortcut commands
 * - Badge updates
 */

import { saveOrSignIn } from "./api.js";
import { consumeAuthState } from "./constants.js";

/**
 * Store the API token along with the origin of the server that issued it.
 */
async function setApiToken(token, origin) {
  await chrome.storage.sync.set({ apiCredentials: { token, origin } });
}

/**
 * Set the tab's badge, clearing it after `clearAfterMs` if given. Never
 * throws: a save retried after connecting may outlive its tab.
 */
async function setBadge(tabId, text, color, clearAfterMs) {
  try {
    await chrome.action.setBadgeText({ text, tabId });
    if (text) {
      await chrome.action.setBadgeBackgroundColor({ color, tabId });
    }
  } catch (err) {
    console.log("Could not set badge:", err.message);
    return;
  }
  if (clearAfterMs) {
    setTimeout(() => setBadge(tabId, ""), clearAfterMs);
  }
}

/**
 * Save `url`, reporting progress on the tab's badge.
 */
async function saveWithBadge(tabId, url, title, failureLog) {
  await setBadge(tabId, "...", "#71717a");

  try {
    if (await saveOrSignIn(url, title, tabId)) {
      await setBadge(tabId, "\u2713", "#16a34a", 2000);
    } else {
      await setBadge(tabId, "");
    }
  } catch (err) {
    console.error(failureLog, err);
    await setBadge(tabId, "!", "#dc2626", 3000);
  }
}

/**
 * Save the current tab's page.
 */
async function saveCurrentTab(tab) {
  if (!tab || !tab.url) {
    console.error("No tab URL available");
    return;
  }

  await saveWithBadge(tab.id, tab.url, tab.title, "Save failed:");
}

// Create context menu on install
chrome.runtime.onInstalled.addListener(() => {
  // Tokens stored before apiCredentials don't record which server issued them
  chrome.storage.sync.remove("apiToken");

  chrome.contextMenus.create({
    id: "save-to-lion-reader",
    title: "Save to Lion Reader",
    contexts: ["page", "link"],
  });
});

// Handle context menu clicks
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === "save-to-lion-reader") {
    if (info.linkUrl) {
      await saveWithBadge(tab.id, info.linkUrl, null, "Save link failed:");
    } else {
      // Saving current page
      await saveCurrentTab(tab);
    }
  }
});

// Handle keyboard shortcut commands
chrome.commands.onCommand.addListener(async (command) => {
  if (command === "save-page") {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      await saveCurrentTab(tab);
    }
  }
});

// Listen for navigation to the callback URL to store the token, then make the
// save that sent the user to connect
chrome.webNavigation.onCompleted.addListener(
  async (details) => {
    try {
      const url = new URL(details.url);
      const token = url.searchParams.get("token");
      const status = url.searchParams.get("status");
      const state = url.searchParams.get("state");
      if (status !== "success" || !token || !state) {
        return;
      }
      const pendingSave = await consumeAuthState(state, url.origin);
      if (!pendingSave) {
        return;
      }

      await setApiToken(token, url.origin);
      console.log("API token stored successfully");

      // Close the tab after a short delay to let the user see the success message
      setTimeout(async () => {
        try {
          await chrome.tabs.remove(details.tabId);
        } catch (err) {
          // Tab might already be closed
          console.log("Could not close tab:", err.message);
        }
      }, 1500);

      await saveWithBadge(
        pendingSave.tabId,
        pendingSave.url,
        pendingSave.title,
        "Save after connecting failed:"
      );
    } catch (err) {
      console.error("Error processing callback:", err);
    }
  },
  { url: [{ pathEquals: "/extension/callback" }] }
);
