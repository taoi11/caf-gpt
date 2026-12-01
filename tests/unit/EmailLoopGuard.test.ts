/**
 * tests/unit/EmailLoopGuard.test.ts
 *
 * Unit tests for auto-reply detection utilities
 *
 * Tests:
 * - Detect auto-submitted replies
 * - Detect precedence bulk/list/junk
 * - Detect delivery status content types
 * - Detect auto-reply headers
 * - Avoid false positives on subject-only signals
 * - Expose only log-safe categories and allowlisted header names
 */

import { describe, expect, it } from "vitest";
import { detectAutoReply } from "../../src/email/utils/EmailLoopGuard";
import { createMockParsedEmail } from "../mocks";

describe("EmailLoopGuard", () => {
  it.each([
    ["Auto-Submitted", "auto-replied", /Auto-Submitted/i],
    ["Precedence", "bulk", /Precedence/i],
    ["Content-Type", "multipart/report; report-type=delivery-status", /Content-Type/i],
    ["Content-Type", " Message/Delivery-Status ", /Content-Type/i],
    ["X-AutoReply", "yes", /Auto-reply headers/i],
  ])("ignores mail with %s: %s", (name, value, reason) => {
    const result = detectAutoReply(createMockParsedEmail({ headers: { [name]: value } }));
    expect(result.ignore).toBe(true);
    expect(result.reasons.join(" ")).toMatch(reason);
  });

  it("does not treat a MIME parameter containing a report type as a delivery report", () => {
    const email = createMockParsedEmail({
      headers: { "Content-Type": 'text/plain; name="multipart/report meeting notes.txt"' },
    });

    expect(detectAutoReply(email)).toMatchObject({ ignore: false, categories: [] });
  });

  it("should not ignore subject-only auto-reply patterns", () => {
    const email = createMockParsedEmail({
      subject: "Out of office reply",
      headers: {},
    });

    const result = detectAutoReply(email);
    expect(result.ignore).toBe(false);
  });

  it("should include low-confidence reasons when high-confidence match exists", () => {
    const email = createMockParsedEmail({
      subject: "Out of office reply",
      headers: { "Auto-Submitted": "auto-replied" },
    });

    const result = detectAutoReply(email);
    expect(result.ignore).toBe(true);
    expect(result.reasons.join(" ")).toMatch(/Subject/i);
  });

  it("exposes log-safe categories and allowlisted header names", () => {
    const email = createMockParsedEmail({
      subject: "Automatic reply: secret subject",
      from: "noreply@forces.gc.ca",
      headers: {
        "Auto-Submitted": "auto-replied (secret)",
        "X-Auto-Response-Suppress": "All",
        Precedence: "bulk",
      },
    });

    const result = detectAutoReply(email);
    expect(result.ignore).toBe(true);
    expect(result.categories).toEqual([
      "auto_submitted",
      "precedence",
      "auto_reply_header",
      "subject_pattern",
      "sender_pattern",
    ]);
    expect(result.matchedHeaders).toEqual(["auto-submitted", "x-auto-response-suppress"]);
    const logSafe = JSON.stringify({ c: result.categories, h: result.matchedHeaders });
    expect(logSafe).not.toMatch(/secret|noreply@|forces\.gc\.ca/);
  });

  it("merges duplicate header names without losing the first case-insensitive value", () => {
    const result = detectAutoReply(
      createMockParsedEmail({
        headers: { Precedence: "bulk", precedence: "normal" },
      })
    );

    expect(result.reasons).toEqual(["Precedence: bulk, normal"]);
    expect(result.categories).toEqual(["precedence"]);
  });

  it("returns empty categories when not ignored", () => {
    const result = detectAutoReply(createMockParsedEmail({ headers: {} }));
    expect(result).toEqual({ ignore: false, reasons: [], categories: [], matchedHeaders: [] });
  });
});
