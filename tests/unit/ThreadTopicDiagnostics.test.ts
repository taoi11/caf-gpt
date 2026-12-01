/**
 * tests/unit/ThreadTopicDiagnostics.test.ts
 *
 * Unit tests for boolean-only conversation-topic diagnostics
 *
 * Top-level declarations:
 * - hasSubjectTag suite: Verifies gateway tag detection around reply/forward prefixes
 * - describeThreadTopic suite: Verifies presence/match booleans and that no values leak
 */

import { describe, expect, it, vi } from "vitest";
import { describeThreadTopic, hasSubjectTag } from "../../src/email/utils/ThreadTopicDiagnostics";

describe("hasSubjectTag", () => {
  it.each([
    "[EXTERNAL] Leave request",
    "Re: [EXTERNAL] Leave request",
    "[EXTERNAL] RE: Leave request",
    "FW: [Ext] Leave request",
    "RE: FW: [External Sender] Leave request",
    "CAUTION: Leave request",
    "EXTERNAL: Leave request",
    "Re: CAUTION: Leave request",
    "*EXTERNAL* Leave request",
    "EXTERNAL - Leave request",
    "  [EXTERNAL]Leave request",
    "[外部] Leave request",
    "Re: [ВНЕШНИЙ] Leave request",
  ])("detects a tag in %j", (subject) => {
    expect(hasSubjectTag(subject)).toBe(true);
  });

  it.each([
    "Leave request",
    "Re: Leave request",
    "RE[2]: FW: Leave request",
    "Re: Leave request [EXTERNAL]",
    "Re: Externally funded course",
    "Cautionary tale",
    "[2] Leave request",
    "EXT-123 ticket",
    "",
  ])("finds no tag in %j", (subject) => {
    expect(hasSubjectTag(subject)).toBe(false);
  });

  it("stops after a bounded number of stacked prefixes", () => {
    expect(hasSubjectTag(`${"Re: ".repeat(20)}[EXTERNAL] Leave request`)).toBe(false);
  });
});

describe("describeThreadTopic", () => {
  it("reports no topic when the inbound has no Thread-Topic", () => {
    expect(describeThreadTopic({}, "Re: Leave request")).toEqual({
      threadTopicPresent: false,
      threadTopicMatches: false,
      subjectHasTag: false,
    });
    expect(describeThreadTopic(undefined, "Leave request").threadTopicPresent).toBe(false);
    expect(describeThreadTopic({ "thread-topic": "   " }, "").threadTopicPresent).toBe(false);
  });

  it("matches the normalized subject, ignoring case and whitespace", () => {
    expect(
      describeThreadTopic({ "thread-topic": " leave  REQUEST " }, "RE:  Leave request")
    ).toEqual({ threadTopicPresent: true, threadTopicMatches: true, subjectHasTag: false });
    expect(
      describeThreadTopic({ "thread-topic": "Leave request" }, "Leave request").threadTopicMatches
    ).toBe(true);
  });

  it.each([
    ["=?UTF-8?Q?Cong=C3=A9_annuel?=", "Re: Congé annuel"],
    ["=?utf-8?B?Q29uZ8OpIGFubnVlbA==?=", "RE: Congé annuel"],
    ["=?UTF-8?Q?Cong=C3=A9?= annuel", "Congé annuel"],
  ])("decodes an RFC 2047 Thread-Topic %j before comparing", (topic, subject) => {
    expect(describeThreadTopic({ "thread-topic": topic }, subject).threadTopicMatches).toBe(true);
  });

  it("treats a malformed encoded word as a raw, non-matching topic", () => {
    expect(
      describeThreadTopic({ "thread-topic": "=?UTF-8?B?***?=" }, "Re: Leave request")
    ).toStrictEqual({ threadTopicPresent: true, threadTopicMatches: false, subjectHasTag: false });
  });

  it("retains the raw topic when encoded-word decoding throws", () => {
    const topic = "=?UTF-8?Q?Cong=C3=A9_annuel?=";

    const decoder = vi.spyOn(TextDecoder.prototype, "decode").mockImplementationOnce(() => {
      throw new Error("decoder failed");
    });

    try {
      expect(
        describeThreadTopic({ "thread-topic": topic }, `Re: ${topic}`).threadTopicMatches
      ).toBe(true);
    } finally {
      decoder.mockRestore();
    }
  });

  it("matches when a prepended gateway tag leaves the topic as the subject's tail", () => {
    expect(
      describeThreadTopic({ "thread-topic": "Leave request" }, "[EXTERNAL] Re: Leave request")
    ).toEqual({ threadTopicPresent: true, threadTopicMatches: true, subjectHasTag: true });
  });

  it("normalizes exactly one Exchange prefix, so stacked prefixes do not match", () => {
    const topic = { "thread-topic": "Leave request" };
    expect(describeThreadTopic(topic, "FW: Leave request").threadTopicMatches).toBe(true);
    expect(describeThreadTopic(topic, "Fwd: Leave request").threadTopicMatches).toBe(true);
    expect(describeThreadTopic(topic, "Re: FW: Leave request").threadTopicMatches).toBe(false);
    expect(describeThreadTopic(topic, "RE: Re[2]: Leave request").threadTopicMatches).toBe(false);
  });

  it("uses the suffix check when Exchange cannot normalize the subject", () => {
    const topic = { "thread-topic": "Leave request" };
    expect(describeThreadTopic(topic, "Re[2]: Leave request").threadTopicMatches).toBe(true);
    expect(describeThreadTopic(topic, "Antw: Leave request").threadTopicMatches).toBe(true);
    expect(describeThreadTopic(topic, "Updated Leave request").threadTopicMatches).toBe(true);
  });

  it("does not use the suffix check when Exchange could normalize a prefixed subject", () => {
    expect(
      describeThreadTopic({ "thread-topic": "Leave request" }, "Re: Updated Leave request")
        .threadTopicMatches
    ).toBe(false);
  });

  it("reports a mismatch when the subject no longer carries the topic", () => {
    expect(
      describeThreadTopic({ "thread-topic": "Leave request" }, "Re: Leave request [EXTERNAL]")
    ).toEqual({ threadTopicPresent: true, threadTopicMatches: false, subjectHasTag: false });
    expect(
      describeThreadTopic({ "thread-topic": "Leave request" }, "Re: Course nomination")
        .threadTopicMatches
    ).toBe(false);
  });

  it("returns exactly the three boolean fields", () => {
    expect(
      describeThreadTopic({ "thread-topic": "Leave request" }, "Re: [EXTERNAL] Leave request")
    ).toStrictEqual({ threadTopicPresent: true, threadTopicMatches: false, subjectHasTag: true });
  });
});
