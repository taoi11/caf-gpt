/**
 * tests/unit/ReplyRecipients.test.ts
 *
 * Unit tests for Outlook-style successful-response recipient resolution
 *
 * Top-level declarations:
 * - resolve: Runs reply-all against the standard fixture or an alternate identity config.
 * - ReplyRecipients test suite: Verifies primary selection, filtering, ordering, and limits
 */

import { describe, expect, it } from "vitest";
import type { AppConfig } from "../../src/config";
import type { ParsedEmailData } from "../../src/email/types";
import {
  isAuthorizedEmailAddress,
  resolveReplyRecipients,
} from "../../src/email/utils/ReplyRecipients";
import { EmailValidationError } from "../../src/errors";
import { createMockParsedEmail } from "../mocks/email";

const config: AppConfig = {
  email: {
    agentFromEmail: "agent@caf-gpt.com",
    monitoredAddresses: ["agent@caf-gpt.com", "pacenote@caf-gpt.com"],
  },
  authorization: {
    authorizedDomains: ["forces.gc.ca"],
    authorizedEmails: ["ally@example.com"],
  },
  llm: {
    models: {
      primeFoo: { model: "test", temperature: 0, maxOutputTokens: 1 },
      leaveFoo: { model: "test", temperature: 0, maxOutputTokens: 1 },
      paceFoo: { model: "test", temperature: 0, maxOutputTokens: 1 },
      doadFoo: { model: "test", temperature: 0, maxOutputTokens: 1 },
      qroFoo: { model: "test", temperature: 0, maxOutputTokens: 1 },
      memoryFoo: { model: "test", temperature: 0, maxOutputTokens: 1 },
    },
  },
};

/** Resolves reply-all with only the supplied fields changed from the default email fixture. */
function resolve(overrides: Partial<ParsedEmailData>, app = config) {
  return resolveReplyRecipients(createMockParsedEmail(overrides), app);
}

describe("resolveReplyRecipients", () => {
  it("uses every valid unique Reply-To mailbox as a primary recipient", () => {
    const result = resolve({
      replyTo: ["First@outside.example", "second@example.net", "FIRST@outside.example"],
      replyToPresent: true,
    });

    expect(result).toEqual({
      to: ["first@outside.example", "second@example.net"],
      cc: [],
    });
  });

  it("ignores malformed Reply-To values when valid mailboxes remain", () => {
    const result = resolve({
      replyTo: ["not-an-address", "valid@example.net"],
      replyToPresent: true,
    });

    expect(result.to).toEqual(["valid@example.net"]);
  });

  it("falls back to RFC From when Reply-To has no valid mailbox", () => {
    const result = resolve({
      envelopeFrom: "authorized@forces.gc.ca",
      from: "External@outside.example",
      replyTo: ["not-an-address"],
      replyToPresent: true,
    });

    expect(result.to).toEqual(["external@outside.example"]);
  });

  it("collects original To then Cc in stable order without authorization filtering", () => {
    const result = resolve({
      to: ["first@example.net", "second@outside.example"],
      cc: ["third@example.org", "ally@example.com"],
    });

    expect(result.cc).toEqual([
      "first@example.net",
      "second@outside.example",
      "third@example.org",
      "ally@example.com",
    ]);
  });

  it("removes service addresses, primary recipients, sender identities, and malformed values", () => {
    const result = resolve({
      envelopeFrom: "envelope@forces.gc.ca",
      from: "header@example.net",
      replyTo: ["primary@example.org"],
      replyToPresent: true,
      to: [
        "agent@caf-gpt.com",
        "other@caf-gpt.com",
        "primary@example.org",
        "envelope@forces.gc.ca",
      ],
      cc: ["header@example.net", "not-an-address", "kept@outside.example"],
    });

    expect(result).toEqual({
      to: ["primary@example.org"],
      cc: ["kept@outside.example"],
    });
  });

  it("removes configured self addresses outside the CAF-GPT domain", () => {
    const externalAliasConfig: AppConfig = {
      ...config,
      email: {
        agentFromEmail: "service@forces.gc.ca",
        monitoredAddresses: ["service@forces.gc.ca", "pace@example.net"],
      },
    };

    const result = resolve(
      { to: ["service@forces.gc.ca", "pace@example.net", "member@example.net"] },
      externalAliasConfig
    );

    expect(result.cc).toEqual(["member@example.net"]);
  });

  it("deduplicates recipients case-insensitively while preserving first occurrence order", () => {
    const result = resolve({
      replyTo: ["Primary@example.net"],
      replyToPresent: true,
      to: ["First@example.net", "first@example.net"],
      cc: ["FIRST@EXAMPLE.NET", "Second@example.net", "second@example.net"],
    });

    expect(result.cc).toEqual(["first@example.net", "second@example.net"]);
  });

  it("cannot propagate Bcc because ParsedEmailData has no Bcc field", () => {
    const email = createMockParsedEmail({ to: ["visible@example.net"], cc: [] });
    const withBcc = { ...email, bcc: ["hidden@example.net"] };

    expect(resolveReplyRecipients(withBcc, config).cc).toEqual(["visible@example.net"]);
  });

  it("fails if neither Reply-To nor From is a valid non-service mailbox", () => {
    expect(() => resolve({ replyTo: ["agent@caf-gpt.com"], from: "not-an-address" })).toThrow(
      "Successful reply requires a valid non-service mailbox"
    );
  });

  it("accepts exactly 50 combined To and Cc recipients", () => {
    const replyTo = ["first@example.net", "second@example.net"];
    const cc = Array.from({ length: 48 }, (_, index) => `member${index}@example.net`);

    const result = resolve({ replyTo, replyToPresent: true, to: cc, cc: [] });

    expect(result.to).toHaveLength(2);
    expect(result.cc).toHaveLength(48);
  });

  it("rejects 51 combined recipients rather than truncating", () => {
    const replyTo = ["first@example.net", "second@example.net"];
    const cc = Array.from({ length: 49 }, (_, index) => `member${index}@example.net`);

    expect(() => resolve({ replyTo, replyToPresent: true, to: cc, cc: [] })).toThrow(
      EmailValidationError
    );
  });
});

describe("isAuthorizedEmailAddress", () => {
  it.each([
    ["Ally <ALLY@example.com>", true],
    ["member@forces.gc.ca", true],
    ["member@notforces.gc.ca", false],
    ["not a mailbox", false],
  ])("applies exact authorization to %j", (address, expected) => {
    expect(isAuthorizedEmailAddress(address, config.authorization)).toBe(expected);
  });
});
