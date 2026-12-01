/**
 * tests/unit/EmailComposer.test.ts
 * Model-context quote layout and optional fields.
 * - formatQuotedContent suite: Verifies Outlook-style headers and unprefixed body.
 */

import { describe, expect, it } from "vitest";
import { formatQuotedContent } from "../../src/email/components/EmailComposer";
import { createMockParsedEmail } from "../mocks/email";

describe("formatQuotedContent", () => {
  it("should format content with Outlook-style headers", () => {
    const formatted = formatQuotedContent(
      createMockParsedEmail({
        from: "sender@example.com",
        to: ["recipient@example.com"],
        cc: [],
        subject: "Original Subject",
        date: new Date("2024-01-01T12:00:00Z"),
        body: "Original message body.\nLine 2.",
      })
    );

    expect(formatted).toBe(
      "\n\n________________________________\nFrom: sender@example.com\nSent: Mon, 01 Jan 2024 12:00:00 GMT\nTo: recipient@example.com\nSubject: Original Subject\n\nOriginal message body.\nLine 2."
    );
    expect(formatted).not.toMatch(/^> /m); // Should not start lines with '> '
  });

  it.each([
    [{ cc: ["cc1@example.com", "cc2@example.com"] }, "Cc: cc1@example.com; cc2@example.com"],
    [{ to: ["to1@example.com", "to2@example.com"] }, "To: to1@example.com; to2@example.com"],
  ])("joins multiple recipients: %j", (overrides, expected) => {
    expect(formatQuotedContent(createMockParsedEmail(overrides))).toContain(expected);
  });

  it("should handle missing body gracefully", () => {
    const originalMessage = createMockParsedEmail({
      body: "",
      date: undefined,
    });

    const formatted = formatQuotedContent(originalMessage);

    expect(formatted).toContain("From: ");
    expect(formatted).toContain("Sent: Unknown date");
    expect(formatted).not.toContain("Original message body.");
  });
});
