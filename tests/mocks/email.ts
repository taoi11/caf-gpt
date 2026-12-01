/**
 * tests/mocks/email.ts
 *
 * Mock email utilities for testing
 *
 * Top-level declarations:
 * - createMockParsedEmail: Creates mock parsed email object
 */

import type { ParsedEmailData } from "../../src/email/types";

/** Builds a parsed email fixture with per-test overrides. */
export function createMockParsedEmail(overrides?: Partial<ParsedEmailData>): ParsedEmailData {
  return {
    envelopeFrom: "test@forces.gc.ca",
    envelopeTo: "agent@caf-gpt.com",
    from: "test@forces.gc.ca",
    replyTo: [],
    replyToPresent: false,
    to: ["agent@caf-gpt.com"],
    cc: [],
    subject: "Test Subject",
    headers: {},
    body: "Test email body content.",
    messageId: "<test-123@forces.gc.ca>",
    references: "",
    date: new Date("2024-12-18T12:00:00-05:00"),
    ...overrides,
  };
}
