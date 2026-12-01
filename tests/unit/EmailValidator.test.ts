/**
 * tests/unit/EmailValidator.test.ts
 *
 * Unit tests for email validation utilities
 *
 * Tests:
 * - Email address format validation
 * - Email content validation
 */

import { describe, expect, it } from "vitest";
import type { ParsedEmailData } from "../../src/email/types";
import {
  isValidEmailAddress,
  isValidMessageId,
  parseMessageIdList,
  validateEmailContent,
} from "../../src/email/utils/EmailValidator";

type InvalidEmailInput = null | undefined | number;

// SAFETY: This intermediate value preserves the same function for a deliberate runtime-boundary test.
const runtimeEmailAddressValidator = isValidEmailAddress as unknown;

// SAFETY: The validator Zod-parses its argument before using it, so these invalid values are rejected.
const validateUntrustedEmailAddress = runtimeEmailAddressValidator as (
  email: InvalidEmailInput
) => boolean;

describe("EmailValidator", () => {
  describe("isValidEmailAddress", () => {
    it("should validate correct email addresses", () => {
      expect(isValidEmailAddress("user@forces.gc.ca")).toBe(true);
      expect(isValidEmailAddress("test.user@example.com")).toBe(true);
      expect(isValidEmailAddress("admin+tag@domain.org")).toBe(true);
    });

    it("should reject invalid email addresses", () => {
      expect(isValidEmailAddress("")).toBe(false);
      expect(isValidEmailAddress("not-an-email")).toBe(false);
    });

    it("should reject emails exceeding RFC 5321 length limit", () => {
      const longEmail = `${"a".repeat(255)}@domain.com`;
      expect(isValidEmailAddress(longEmail)).toBe(false);
    });

    it("handles display names without accepting a raw padded mailbox", () => {
      expect(isValidEmailAddress("Option <admin+tag@domain.org>")).toBe(true);
      expect(isValidEmailAddress(" admin+tag@domain.org ")).toBe(false);
    });

    it("should handle edge cases", () => {
      expect(validateUntrustedEmailAddress(null)).toBe(false);
      expect(validateUntrustedEmailAddress(undefined)).toBe(false);
      expect(validateUntrustedEmailAddress(123)).toBe(false);
    });
  });

  describe("validateEmailContent", () => {
    /** Validates a current, well-formed email with the provided overrides. */
    function validate(overrides: Partial<ParsedEmailData> = {}) {
      return validateEmailContent({
        envelopeFrom: "sender@forces.gc.ca",
        envelopeTo: "agent@caf-gpt.com",
        from: "sender@forces.gc.ca",
        replyTo: [],
        replyToPresent: false,
        to: ["recipient@forces.gc.ca"],
        subject: "Test Subject",
        body: "Test email body content.",
        cc: [],
        messageId: "<test-123@forces.gc.ca>",
        date: new Date(),
        ...overrides,
      });
    }

    it.each([
      ["a well-formed email", {}],
      ["an HTML-only email", { body: "   ", html: "<div><p>Hello</p><p>World</p></div>" }],
    ])("accepts %s with no errors", (_label, overrides) => {
      const result = validate(overrides);
      expect(result.isValid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it.each([
      ["Missing sender address", { from: "" }],
      ["Email body is empty", { body: "   " }],
      ["Email body exceeds size limit", { body: "A".repeat(1_000_001) }],
      ["Email HTML body exceeds size limit", { body: "   ", html: "A".repeat(1_000_001) }],
      ["Invalid Message-ID format", { messageId: "invalid-message-id" }],
      ["Subject exceeds safe single-line length", { subject: "A".repeat(901) }],
    ])("rejects %s", (message, overrides) => {
      const result = validate(overrides);
      expect(result.isValid).toBe(false);
      expect(result.errors).toContain(message);
    });

    it("rejects a malformed sender with a format error", () => {
      const result = validate({ from: "invalid-email" });
      expect(result.isValid).toBe(false);
      expect(result.errors[0]).toContain("Invalid sender email format");
    });

    it("warns about a missing subject without rejecting it", () => {
      const result = validate({ subject: "" });
      expect(result.isValid).toBe(true);
      expect(result.warnings).toContain("Missing email subject");
    });

    it.each([
      ["Subject line is unusually long", { subject: "A".repeat(201) }],
      [
        "Email contains potentially suspicious content",
        { body: "URGENT: Click here for free money!" },
      ],
    ])("warns: %s", (warning, overrides) => {
      expect(validate(overrides).warnings).toContain(warning);
    });

    it.each([
      ["subject", "subject", "Question\r\nBcc: leak@forces.gc.ca"],
      ["message id", "messageId", "<id@forces.gc.ca>\r\nBcc: leak@forces.gc.ca"],
      ["in reply to", "inReplyTo", "<id@forces.gc.ca>\u0000"],
      ["references", "references", "<root@forces.gc.ca>\n<next@forces.gc.ca>"],
    ])("rejects control characters in %s", (_label, field, value) => {
      expect(validate({ [field]: value }).isValid).toBe(false);
    });

    it.each([" ", ""])("accepts a multi-ID In-Reply-To with separator %j", (separator) => {
      const ids = ["<first@example.org>", "<second@example.org>"];
      const inReplyTo = ids.join(separator);

      expect(validate({ inReplyTo }).isValid).toBe(true);
      expect(parseMessageIdList(inReplyTo)).toEqual(ids);
    });

    it("rejects unrelated text interleaved with valid In-Reply-To IDs", () => {
      const result = validate({ inReplyTo: "<first@example.org> junk <second@example.org>" });

      expect(result.errors).toContain("Invalid In-Reply-To format");
    });

    it("allows malformed non-control References tokens for outbound filtering", () => {
      expect(
        validate({ references: "<root@forces.gc.ca> malformed <next@forces.gc.ca>" }).isValid
      ).toBe(true);
    });

    it.each([
      [-31, "Email is more than 30 days old"],
      [2, "Email date is in the future"],
    ])("warns for a date %i days from now", (days, warning) => {
      const date = new Date();
      date.setDate(date.getDate() + days);
      expect(validate({ date }).warnings).toContain(warning);
    });
  });

  describe("isValidMessageId", () => {
    it.each([
      "<simple@forces.gc.ca>",
      "<first.last+tag@mail.example>",
      "<opaque_123@localhost>",
    ])("accepts practical ASCII Message-ID %s", (value) => {
      expect(isValidMessageId(value)).toBe(true);
    });

    it.each([
      "id@forces.gc.ca",
      "<bad space@forces.gc.ca>",
      "<bad@-forces.gc.ca>",
      "<bad@forces..gc.ca>",
      " <id@forces.gc.ca>",
      "<id@forces.gc.ca>\r\nBcc: leak@forces.gc.ca",
    ])("rejects malformed Message-ID %s", (value) => {
      expect(isValidMessageId(value)).toBe(false);
    });
  });

  describe("parseMessageIdList", () => {
    it("extracts ids separated by any whitespace or none, in order", () => {
      expect(parseMessageIdList(" <a@x.ca>\r\n\t<b@x.ca><c@x.ca> ")).toEqual([
        "<a@x.ca>",
        "<b@x.ca>",
        "<c@x.ca>",
      ]);
    });

    it("drops malformed tokens and handles missing values", () => {
      expect(parseMessageIdList("bare@x.ca <bad space@x.ca> <ok@x.ca>")).toEqual(["<ok@x.ca>"]);
      expect(parseMessageIdList("=?utf-8?Q?<forged@x.ca>=00?=")).toEqual([]);
      expect(parseMessageIdList(undefined)).toEqual([]);
      expect(parseMessageIdList("")).toEqual([]);
    });
  });
});
