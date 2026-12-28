/**
 * Unit tests run without Redis ("unit: pure logic, no DB" in tests/CLAUDE.md).
 * Code that reaches Redis fails open, so a unit test that touches it would
 * still pass: by timing out against a missing server in CI, or against a real
 * one on a developer's machine. Constructing a client fails the test instead.
 * The app caches its client (null after this throws), so only a file's first
 * offender fails: re-run after fixing it.
 */

import { afterAll, afterEach, vi } from "vitest";

let constructed: Error | null = null;

vi.mock("ioredis", () => {
  class Redis {
    constructor() {
      constructed = new Error(
        "A unit test constructed a Redis client: move it to tests/integration, or pass the Redis-backed dependency in"
      );
      throw constructed;
    }
  }
  return { default: Redis, Redis };
});

function failIfConstructed(): void {
  const error = constructed;
  constructed = null;
  if (error) throw error;
}

afterEach(failIfConstructed);
// A client built by a timer or unawaited promise after the file's last test.
afterAll(failIfConstructed);
