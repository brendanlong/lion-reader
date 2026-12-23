/**
 * A text-only email (no HTML part) is rendered as HTML, so its paragraphs and
 * links survive the read path's sanitizer (#2507).
 */

import { describe, it, expect, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "../../src/server/db";
import { users } from "../../src/server/db/schema";
import { generateUuidv7 } from "../../src/lib/uuidv7";
import { processInboundEmail } from "../../src/server/email/process-inbound";
import { createCaller } from "../../src/server/trpc/root";
import { createAuthContext, createTestIngestAddress, createTestUser } from "./helpers";

describe("text-only inbound email", () => {
  const userIds: string[] = [];
  afterAll(async () => {
    for (const id of userIds) await db.delete(users).where(eq(users.id, id));
  });

  it("keeps its paragraph breaks and <url> links through entries.get", async () => {
    const userId = await createTestUser();
    userIds.push(userId);
    const token = `token-${generateUuidv7()}`;
    await createTestIngestAddress(userId, { token });

    const result = await processInboundEmail(db, {
      to: `${token}@ingest.lionreader.com`,
      from: { address: `plain-${generateUuidv7()}@example.com`, name: "Plain" },
      subject: "Plain text",
      messageId: `<${generateUuidv7()}@example.com>`,
      text: "Hello all,\n\nRead it here: <https://example.com/post>\n\n- one\n- two\n",
      headers: {},
    });
    expect(result.success).toBe(true);

    const caller = createCaller(await createAuthContext(userId));
    const { entry } = await caller.entries.get({ id: result.entryId! });

    expect(entry.contentOriginal).toMatch(/<a [^>]*href="https:\/\/example\.com\/post"/);
    expect(entry.contentOriginal!.match(/<p>/g)).toHaveLength(3);
    expect(entry.contentOriginal).toMatch(/- one<br\s*\/?>- two/);
  });
});
