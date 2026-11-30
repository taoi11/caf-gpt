/**
 * tests/unit/LogRedaction.test.ts
 *
 * Unit tests for privacy-preserving email-path log helpers and safe error metadata
 *
 * Top-level declarations and tests:
 * - namedError: Creates a custom provider-style error.
 * - toLoggableErrorName/toLoggableErrorCode pass allowlisted values and classify everything else
 * - every AI_* error name in the installed AI SDK builds is allowlisted (drift guard)
 * - getLogSafeDomain returns only the domain portion of an address
 * - createEmailRef is random, 16 hex chars, and unique per call
 * - getEmailRefFromHeaders reuses a well-formed Worker ref and never falls back to a shared constant
 * - getSafeErrorMetadata never leaks non-allowlisted error names or codes
 * - toLoggableToolReadDiagnostics keeps only read_file counts and the fixed reason code
 * - toLoggableQuoteDiagnostics keeps only quote flags, counts, and the fixed failure reason
 * - toLoggableSentZoneDiagnostics keeps only the zone source, offset, found flag, and fixed reason
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createEmailRef,
  EMAIL_REF_HEADER,
  getAiUpstreamCode,
  getEmailRefFromHeaders,
  getLogSafeDomain,
  OTHER_ERROR_CODE,
  OTHER_ERROR_NAME,
  toLoggableErrorCode,
  toLoggableErrorName,
  toLoggableQuoteDiagnostics,
  toLoggableSentZoneDiagnostics,
  toLoggableToolReadDiagnostics,
} from "../../src/email/utils/LogRedaction";
import { EmailParsingError, QuotedHistoryError } from "../../src/errors";
import { getSafeErrorMetadata } from "../../src/Logger";

const EMAIL_REF_PATTERN = /^[0-9a-f]{16}$/;

/** Gives an error a custom name, as errors thrown by providers do. */
function namedError(name: string, message: string): Error {
  return Object.assign(new Error(message), { name });
}

describe("getAiUpstreamCode", () => {
  it.each([
    ["InferenceUpstreamError", "5006: bad input text", 5006],
    ["AiInternalError", "3040: capacity", 3040],
    ["Error", "5006: looks like a code", undefined],
    ["InferenceUpstreamError", "raw body 5006:", undefined],
    ["InferenceUpstreamError", "user@forces.gc.ca", undefined],
  ])("extracts only a leading code from an allowlisted %s: %j", (name, message, expected) => {
    expect(getAiUpstreamCode(namedError(name, message))).toBe(expected);
  });

  it("rejects a string with a leading code", () => {
    expect(getAiUpstreamCode("5006: string")).toBeUndefined();
  });
});

describe("toLoggableErrorName", () => {
  it.each([
    "TypeError",
    "EmailParsingError",
    "AI_APICallError",
    "InferenceUpstreamError",
    "AiInternalError",
  ])("keeps the allowlisted name %s", (name) => expect(toLoggableErrorName(name)).toBe(name));

  it.each([
    "ProjectFalcon",
    "Delivery to user@forces.gc.ca failed",
    "",
    undefined,
  ])("classifies a non-allowlisted name %j as OtherError", (name) =>
    expect(toLoggableErrorName(name)).toBe(OTHER_ERROR_NAME));
});

describe("AI SDK error name allowlist", () => {
  it("covers every AI_* error name in the installed ai and @ai-sdk/provider builds", () => {
    const require = createRequire(import.meta.url);
    const sdkNames = new Set<string>();

    for (const pkg of ["ai", "@ai-sdk/provider"]) {
      const packageDir = dirname(require.resolve(`${pkg}/package.json`));
      const source = readFileSync(join(packageDir, "dist", "index.mjs"), "utf8");

      for (const match of source.matchAll(/"(AI_[A-Za-z]+Error)"/g)) {
        sdkNames.add(match[1]);
      }
    }

    expect(sdkNames.size).toBeGreaterThan(0);
    const missing = [...sdkNames].filter((name) => toLoggableErrorName(name) !== name);
    expect(missing).toEqual([]);
  });
});

describe("toLoggableErrorCode", () => {
  it.each([
    ["EMAIL_PARSING_ERROR", "EMAIL_PARSING_ERROR"],
    ["ProjectFalcon", OTHER_ERROR_CODE],
    ["rejected user@forces.gc.ca", OTHER_ERROR_CODE],
  ])("maps code %j to %j", (code, expected) => {
    expect(toLoggableErrorCode(code)).toBe(expected);
  });
});

describe("getLogSafeDomain", () => {
  it.each([
    ["Luffy.Dhaliwal@Forces.GC.ca", "forces.gc.ca"],
    ["Name <Someone@Example.com>", "example.com"],
    ["", ""],
    [undefined, ""],
    ["no-at-sign", ""],
    ["a@bad domain with spaces", "invalid"],
  ])("returns only a lowercase domain or safe marker for %j", (email, expected) => {
    expect(getLogSafeDomain(email)).toBe(expected);
  });
});

describe("createEmailRef", () => {
  it("returns 16 hex characters that differ on every call", () => {
    const refs = new Set(Array.from({ length: 50 }, () => createEmailRef()));
    expect(refs.size).toBe(50);

    for (const ref of refs) {
      expect(ref).toMatch(EMAIL_REF_PATTERN);
    }
  });
});

describe("getEmailRefFromHeaders", () => {
  it("reuses the Worker-assigned ref", () => {
    const ref = createEmailRef();
    expect(getEmailRefFromHeaders(new Headers({ [EMAIL_REF_HEADER]: ref }))).toBe(ref);
  });

  it("generates distinct fresh refs when the header is missing or malformed", () => {
    const missingA = getEmailRefFromHeaders(new Headers());
    const missingB = getEmailRefFromHeaders(new Headers());

    const malformed = getEmailRefFromHeaders(
      new Headers({ [EMAIL_REF_HEADER]: "user@forces.gc.ca" })
    );

    expect(missingA).toMatch(EMAIL_REF_PATTERN);
    expect(missingB).toMatch(EMAIL_REF_PATTERN);
    expect(missingA).not.toBe(missingB);
    expect(malformed).toMatch(EMAIL_REF_PATTERN);
    expect([missingA, missingB, malformed]).not.toContain("none");
  });
});

describe("getSafeErrorMetadata", () => {
  it("keeps allowlisted names and codes", () => {
    expect(getSafeErrorMetadata(new EmailParsingError("secret body text"))).toMatchObject({
      errorName: "EmailParsingError",
      errorCode: "EMAIL_PARSING_ERROR",
    });
  });

  it.each([
    ["ProjectFalcon", "ProjectFalcon"],
    ["Delivery to user@forces.gc.ca failed", "rejected recipient user@forces.gc.ca"],
  ])("does not echo unknown names or codes: %j", (name, code) => {
    const metadata = getSafeErrorMetadata(
      Object.assign(namedError(name, "message text"), { code })
    );

    expect(metadata).toEqual({ errorName: OTHER_ERROR_NAME, errorCode: OTHER_ERROR_CODE });
    expect(JSON.stringify(metadata)).not.toContain("@");
  });

  it("classifies non-Error values without echoing them", () => {
    expect(getSafeErrorMetadata("user@forces.gc.ca")).toEqual({ errorName: "UnknownError" });
  });
});

describe("toLoggableToolReadDiagnostics", () => {
  it("keeps the fixed reason and read counts", () => {
    const diagnostics = {
      readReason: "read_ok" as const,
      totalCalls: 3,
      successfulReads: 2,
      badCalls: 1,
      steps: 4,
      indexRows: 82,
      skippedRows: 0,
    };

    expect(toLoggableToolReadDiagnostics(diagnostics)).toEqual(diagnostics);
  });

  it("drops strings, unknown reasons, unknown fields, and non-count numbers", () => {
    const untrusted = JSON.parse(
      JSON.stringify({
        readReason: "member question text",
        question: "What is my leave entitlement?",
        file: "vol-1-administration/ch-16-leave.md",
        title: "Leave Regulations",
        totalCalls: "3",
        successfulReads: 1.5,
        badCalls: -1,
        steps: 2,
        extra: { totalCalls: 3 },
      })
    );

    untrusted.indexRows = Number.POSITIVE_INFINITY;
    const logged = toLoggableToolReadDiagnostics(untrusted);
    expect(logged).toStrictEqual({ steps: 2 });
    const serialized = JSON.stringify(logged);

    for (const content of ["leave", "Leave", "member", "vol-1", "extra"]) {
      expect(serialized).not.toContain(content);
    }
  });

  it("returns no fields for empty diagnostics", () => {
    expect(toLoggableToolReadDiagnostics({})).toStrictEqual({});
  });
});

describe("toLoggableQuoteDiagnostics", () => {
  it("keeps quote flags and counts", () => {
    const diagnostics = {
      quotedHistoryIncluded: true,
      quotedHtml: true,
      quoteSourceBytes: 1234,
      quoteRemovedNodes: 3,
    };

    expect(toLoggableQuoteDiagnostics(diagnostics)).toStrictEqual(diagnostics);
  });

  it("drops content, unknown reasons, and non-count numbers", () => {
    const untrusted = JSON.parse(
      JSON.stringify({
        quotedHistoryIncluded: "yes",
        quotedHtml: "<p>body</p>",
        quoteSourceBytes: -1,
        quoteRemovedNodes: 1.5,
        quoteFailureReason: "Luffy <luffy@forces.gc.ca>",
        subject: "RE: feedback note please",
      })
    );

    const logged = toLoggableQuoteDiagnostics(untrusted);
    expect(logged).toStrictEqual({ quotedHistoryIncluded: false });
    expect(JSON.stringify(logged)).not.toMatch(/luffy|feedback|body/i);
  });

  it("keeps the fixed failure reason", () => {
    const diagnostics = {
      quotedHistoryIncluded: false,
      quoteFailureReason: "quote_missing_date",
    } as const;

    expect(toLoggableQuoteDiagnostics(diagnostics)).toStrictEqual(diagnostics);
  });

  it("logs QuotedHistoryError by its allowlisted name and composition code only", () => {
    expect(getSafeErrorMetadata(new QuotedHistoryError("quote_missing_sender"))).toEqual({
      errorName: "QuotedHistoryError",
      errorCode: "EMAIL_COMPOSITION_ERROR",
      recoverable: false,
    });
  });
});

describe("toLoggableSentZoneDiagnostics", () => {
  it("keeps only the zone source, offset, found flag, and fixed reason", () => {
    // A SentZoneDecision also carries the zone; extra keys never reach the log fields.
    const decision = {
      source: "learned" as const,
      offsetMinutes: -180,
      lineFound: true,
      zone: { offsetMinutes: -180 },
      sent: "October 28, 2026 2:30 PM",
    };

    expect(toLoggableSentZoneDiagnostics(decision)).toEqual({
      quoteSentZoneSource: "learned",
      quoteSentOffsetMinutes: -180,
      quoteSentLineFound: true,
    });
  });

  it("drops unknown reasons and out-of-range offsets", () => {
    expect(
      // SAFETY: deliberately invalid values prove the allowlist rejects them.
      toLoggableSentZoneDiagnostics({
        source: "agent@caf-gpt.com",
        offsetMinutes: 9999,
        lineFound: true,
        reason: "October 28, 2026 2:30 PM",
      } as never)
    ).toStrictEqual({ quoteSentZoneSource: "default", quoteSentLineFound: true });
    expect(
      toLoggableSentZoneDiagnostics({
        source: "default",
        lineFound: true,
        reason: "quoted_sent_unmatched",
      })
    ).toEqual({
      quoteSentZoneSource: "default",
      quoteSentLineFound: true,
      quoteSentReason: "quoted_sent_unmatched",
    });
  });
});
