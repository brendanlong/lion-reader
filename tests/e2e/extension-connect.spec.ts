/**
 * E2E test for how the browser extension gets its token (#2210). Any site can
 * link a signed-in user to /extension/connect, so loading it must mint
 * nothing: only the Connect button does, and it hands the token to the
 * extension's callback with the extension's `state`. The mutation's own
 * protection is `tests/integration/extension-connect.test.ts`.
 */

import { test, expect } from "@playwright/test";
import { eq } from "drizzle-orm";
import crypto from "node:crypto";
import { getDb, createConfirmedUser, loginAs, closeTestConnections } from "./helpers";
import { apiTokens, entries, invites, users } from "../../src/server/db/schema";
import { generateUuidv7 } from "../../src/lib/uuidv7";

test.afterAll(async () => {
  await closeTestConnections();
});

test("loading the connect page changes nothing; Connect mints a save-only token", async ({
  page,
  context,
  baseURL,
}) => {
  const db = getDb();
  const user = await createConfirmedUser(db);
  await loginAs(context, user, baseURL!);
  const tokensOf = () => db.select().from(apiTokens).where(eq(apiTokens.userId, user.id));

  const state = crypto.randomUUID();
  await page.goto(`/extension/connect?state=${state}`);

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

// The e2e instance is invite-only, so this arrives as an invited user would:
// /register's redirect is what login's "Create one" link passes on.
test("a new user who signs up on the way returns to connect", async ({ page }) => {
  const db = getDb();
  const connect = `/extension/connect?state=${crypto.randomUUID()}`;
  const email = `connect-signup-${crypto.randomUUID()}@example.com`;
  const invite = crypto.randomUUID();
  await db.insert(invites).values({
    id: generateUuidv7(),
    token: invite,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });

  await page.goto(`/register?invite=${invite}&redirect=${encodeURIComponent(connect)}`);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password", { exact: true }).fill("a long enough password");
  await page.getByLabel("Confirm password").fill("a long enough password");
  await page.getByRole("button", { name: "Create account" }).click();

  await page.waitForURL(/\/complete-signup\?redirect=/);
  await page.getByRole("checkbox", { name: /Terms of Service/ }).check();
  await page.getByRole("checkbox", { name: /Privacy Policy/ }).check();
  await page.getByRole("button", { name: "Accept" }).click();
  // Stands in for opening the emailed verification link; the page polls for it.
  await db.update(users).set({ emailVerifiedAt: new Date() }).where(eq(users.email, email));

  await expect(page).toHaveURL(connect, { timeout: 15_000 });
});

test("sends a user who hasn't finished signup to finish it, returning to connect", async ({
  page,
  context,
  baseURL,
}) => {
  const db = getDb();
  const user = await createConfirmedUser(db);
  await db.update(users).set({ tosAgreedAt: null }).where(eq(users.id, user.id));
  await loginAs(context, user, baseURL!);
  const state = crypto.randomUUID();

  await page.goto(`/extension/connect?state=${state}`);

  await expect(page).toHaveURL(
    `/complete-signup?redirect=${encodeURIComponent(`/extension/connect?state=${state}`)}`
  );
  expect(await db.select().from(apiTokens).where(eq(apiTokens.userId, user.id))).toHaveLength(0);
});
