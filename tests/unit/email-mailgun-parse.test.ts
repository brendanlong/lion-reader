import { describe, it, expect } from "vitest";
import { parseMailgunEmail } from "../../src/server/email/mailgun";

function mailgunForm(headers: Array<[string, string]>, body = "Hello"): FormData {
  const form = new FormData();
  form.set("from", "Sender <sender@example.com>");
  form.set("recipient", "token@ingest.example.com");
  form.set("subject", "Weekly update");
  form.set("body-plain", body);
  form.set("message-headers", JSON.stringify(headers));
  return form;
}

describe("parseMailgunEmail", () => {
  describe("spam verdict (#2328)", () => {
    it("reads Mailgun's spam flag and score", () => {
      const email = parseMailgunEmail(
        mailgunForm([
          ["X-Mailgun-Sflag", "Yes"],
          ["X-Mailgun-Sscore", "7.4"],
        ])
      );
      expect(email.isSpam).toBe(true);
      expect(email.spamScore).toBeCloseTo(7.4);
    });

    it("marks a message Mailgun flagged No as not spam", () => {
      const email = parseMailgunEmail(
        mailgunForm([
          ["X-Mailgun-Sflag", "No"],
          ["X-Mailgun-Sscore", "-1.2"],
        ])
      );
      expect(email.isSpam).toBe(false);
      expect(email.spamScore).toBeCloseTo(-1.2);
    });

    it("leaves the verdict unset when Mailgun didn't check the message", () => {
      const email = parseMailgunEmail(mailgunForm([["Message-Id", "<a@example.com>"]]));
      expect(email.isSpam).toBeUndefined();
      expect(email.spamScore).toBeUndefined();
    });

    it("can't be overridden by a sender adding its own not-spam headers", () => {
      const email = parseMailgunEmail(
        mailgunForm([
          ["X-Mailgun-Sflag", "No"],
          ["X-Mailgun-Sscore", "-5"],
          ["X-Mailgun-Sflag", "Yes"],
          ["X-Mailgun-Sscore", "9.1"],
        ])
      );
      expect(email.isSpam).toBe(true);
      expect(email.spamScore).toBeCloseTo(9.1);
    });

    it("drops a score too large to store", () => {
      const email = parseMailgunEmail(mailgunForm([["X-Mailgun-Sscore", "1e39"]]));
      expect(email.spamScore).toBeUndefined();
    });
  });

  describe("Message-ID", () => {
    it("uses the Message-ID header without angle brackets", () => {
      const email = parseMailgunEmail(mailgunForm([["Message-Id", "<abc@example.com>"]]));
      expect(email.messageId).toBe("abc@example.com");
    });

    it("gives a redelivery of a message without a Message-ID the same ID (#2328)", () => {
      const headers: Array<[string, string]> = [["Date", "Mon, 16 Nov 2026 10:00:00 +0000"]];
      const first = parseMailgunEmail(mailgunForm(headers));
      const redelivery = parseMailgunEmail(mailgunForm(headers));
      expect(redelivery.messageId).toBe(first.messageId);
    });

    it("falls back to a generated ID for an empty Message-ID", () => {
      const email = parseMailgunEmail(mailgunForm([["Message-Id", "< >"]]));
      expect(email.messageId.trim()).not.toBe("");
    });

    it("gives different messages without a Message-ID different IDs", () => {
      const headers: Array<[string, string]> = [["Date", "Mon, 16 Nov 2026 10:00:00 +0000"]];
      const first = parseMailgunEmail(mailgunForm(headers, "First issue"));
      const second = parseMailgunEmail(mailgunForm(headers, "Second issue"));
      expect(second.messageId).not.toBe(first.messageId);
    });
  });
});
