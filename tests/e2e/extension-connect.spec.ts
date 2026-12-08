/**
 * E2E test for how the browser extension gets its token (#2210). Any site can
 * link a signed-in user to the extension's pages, so loading them must neither
 * save anything nor mint a token: only the Connect button does, and it hands
 * the token to the extension's callback with the extension's `state`.
 * The mutation's own protection is `tests/integration/extension-connect.test.ts`.
 */

import { test, expect } from "@playwright/test";
import { eq } from "drizzle-orm";
import crypto from "node:crypto";
import { getDb, createConfirmedUser, loginAs, closeTestConnections } from "./helpers";
import { apiTokens, entries } from "../../src/server/db/schema";

test.afterAll(async () => {
  await closeTestConnections();
});

test("loading the extension pages changes nothing; Connect mints a save-only token", async ({
  page,
  context,
  baseURL,
}) => {
  const db = getDb();
  const user = await createConfirmedUser(db);
  await loginAs(context, user, baseURL!);
  const tokensOf = () => db.select().from(apiTokens).where(eq(apiTokens.userId, user.id));

  // What an extension from before /extension/connect opens, and what a
  // cross-site link to it looks like.
  const state = crypto.randomUUID();
  await page.goto(
    `/extension/save?url=${encodeURIComponent("https://example.com/attacker")}&title=x&state=${state}`
  );

  await expect(page).toHaveURL(`/extension/connect?state=${state}`);
  await expect(page.getByText(user.email)).toBeVisible();
  expect(await tokensOf()).toHaveLength(0);
  expect(await db.select().from(entries).where(eq(entries.ownerUserId, user.id))).toHaveLength(0);

  await page.getByRole("button", { name: "Connect" }).click();

  await page.waitForURL(/\/extension\/callback\?/);
  const callback = new URL(page.url());
  expect(callback.searchParams.get("status")).toBe("success");
  expect(callback.searchParams.get("state")).toBe(state);
  const token = callback.searchParams.get("token")!;

  const tokens = await tokensOf();
  expect(tokens).toHaveLength(1);
  expect(tokens[0].tokenHash).toBe(crypto.createHash("sha256").update(token).digest("hex"));
  expect(tokens[0].scopes).toEqual(["saved:write"]);
  expect(await db.select().from(entries).where(eq(entries.ownerUserId, user.id))).toHaveLength(0);
});

test("sends a signed-out user to log in, returning to connect", async ({ page }) => {
  const state = crypto.randomUUID();
  await page.goto(`/extension/connect?state=${state}`);

  await expect(page).toHaveURL(
    `/login?redirect=${encodeURIComponent(`/extension/connect?state=${state}`)}`
  );
});
