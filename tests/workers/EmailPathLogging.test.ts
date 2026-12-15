/**
 * tests/workers/EmailPathLogging.test.ts — correlated, redacted inbound email logs.
 * - LoggedLine / LogFieldValue: Captured log fields.
 * - captureLogs / runLogged / expectNoSensitiveContent: Capture and check logs without exposing mail.
 * - createLoggingEmail: Builds the logging fixture with a Worker-assigned ref.
 */

/// <reference types="@cloudflare/vitest-plugin/types" />

import { createExecutionContext, reset } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentCoordinator } from "../../src/agents/AgentCoordinator";
import type { UserAgent } from "../../src/agents/UserAgent";
import { EMAIL_REF_HEADER } from "../../src/email/utils/LogRedaction";
import worker, { createUserAgentResolver } from "../../src/index";
import {
  type AgentEmailOptions,
  createAgentEmail,
  createRoutingMessage,
  mockBindingSend,
  mockSuccessfulReply,
  runAsUser,
} from "./fixtures";

const SENDER = "Luffy.Dhaliwal@forces.gc.ca";
const SUBJECT = "Secret subject line";
const BODY = "Private body text about my leave";
const MESSAGE_ID = "<private-message-id@forces.gc.ca>";
const WORKER_EMAIL_REF = "0123456789abcdef";
const EMAIL_REF_PATTERN = /^[0-9a-f]{16}$/;

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe("inbound email logging contract", () => {
  it("logs receipt and one skipped outcome when Prime Foo declines a reply", async () => {
    const lines = await runLogged(SENDER, async (instance) => {
      vi.spyOn(AgentCoordinator.prototype, "processWithPrimeFoo").mockResolvedValue({
        shouldRespond: false,
        content: "",
      });
      await instance.onEmail(createLoggingEmail({ date: new Date().toUTCString() }));
    });

    const emailRef = WORKER_EMAIL_REF;
    expect(lines.map((line) => line.message)).toEqual([
      "Inbound email received by UserAgent",
      "Inbound email completed without a reply",
      "Inbound email outcome",
    ]);
    expect(lines.every((line) => line.emailRef === emailRef)).toBe(true);
    expect(lines[0]).toMatchObject({
      senderDomain: "forces.gc.ca",
      receivingDomain: "caf-gpt.com",
    });
    expect(lines[2]).toMatchObject({
      level: "info",
      outcome: "skipped",
      reason: "prime_foo_no_response",
    });
    expect(lines[2].durationMs).toEqual(expect.any(Number));
    expectNoSensitiveContent(lines);
  });

  it("logs the auto-reply category and header names without header values", async () => {
    const lines = await runLogged(SENDER, async (instance) => {
      await instance.onEmail(
        createLoggingEmail({ headers: { "Auto-Submitted": "auto-replied secret-value" } })
      );
    });

    const autoReply = lines.find((line) => line.message === "Ignoring auto-reply or bounce email");
    expect(autoReply).toMatchObject({
      categories: ["auto_submitted", "auto_reply_header"],
      matchedHeaders: ["auto-submitted"],
    });
    expect(lines.at(-1)).toMatchObject({ outcome: "skipped", reason: "auto_reply" });
    expect(JSON.stringify(lines)).not.toContain("secret-value");
    expectNoSensitiveContent(lines);
  });

  it("logs the self-loop skip reason", async () => {
    const lines = await runLogged("agent@caf-gpt.com", async (instance) => {
      await instance.onEmail(
        createLoggingEmail({ envelopeFrom: "agent@caf-gpt.com", from: "agent@caf-gpt.com" })
      );
    });

    expect(lines.map((line) => line.message)).toContain("Inbound email skipped by self-loop guard");
    expect(lines.at(-1)).toMatchObject({ outcome: "skipped", reason: "self_sender" });
  });

  it("logs a replied outcome without model output", async () => {
    const lines = await runLogged(SENDER, async (instance) => {
      mockSuccessfulReply(instance, "<p>Model output that must not be logged</p>");
      await instance.onEmail(createLoggingEmail({}));
    });

    expect(lines.at(-1)).toMatchObject({ outcome: "replied", reason: "reply_sent" });
    expect(JSON.stringify(lines)).not.toContain("Model output");
    expectNoSensitiveContent(lines);
  });

  it("logs topic diagnostics on the reply-accepted line as booleans only", async () => {
    const lines = await runLogged(SENDER, async (instance) => {
      mockSuccessfulReply(instance, "<p>Reply</p>");
      await instance.onEmail(createLoggingEmail({ headers: { "Thread-Topic": SUBJECT } }));
    });

    const accepted = lines.find((line) => line.message === "Inbound email reply accepted");
    expect(accepted).toMatchObject({
      outlookThreaded: false,
      threadTopicPresent: true,
      threadTopicMatches: true,
      subjectHasTag: false,
    });
    expectNoSensitiveContent(lines);
  });

  it("logs quoted-history flags and counts on the reply-accepted line, never quote content", async () => {
    const html = `<html><body><p>${BODY}</p><script>alert(1)</script></body></html>`;

    const { lines, sent } = await runAsUser(SENDER, async (instance) => {
      const logs = captureLogs();
      const send = mockSuccessfulReply(instance, "<p>Reply</p>");

      await instance.onEmail(createLoggingEmail({ from: `"Dhaliwal, Luffy" <${SENDER}>`, html }));

      return { lines: logs, sent: send.mock.calls[0][0] };
    });

    // The reply itself does quote the sender, subject, and body.
    expect(sent.html).toContain(BODY);
    expect(sent.text).toContain(`Subject: ${SUBJECT}`);
    const accepted = lines.find((line) => line.message === "Inbound email reply accepted");
    expect(accepted).toMatchObject({
      quotedHistoryIncluded: true,
      quotedHtml: true,
      quoteRemovedNodes: 1,
    });
    // postal-mime keeps the MIME part's trailing line break, so the count may exceed the fixture.
    expect(accepted?.quoteSourceBytes).toBeGreaterThanOrEqual(
      new TextEncoder().encode(html).length
    );
    expect(accepted?.quoteSourceBytes).toBeLessThanOrEqual(
      new TextEncoder().encode(html).length + 2
    );
    expectNoSensitiveContent(lines);
    expect(JSON.stringify(lines).toLowerCase()).not.toContain("dhaliwal");
  });

  it("logs a fixed quote failure reason and sends the funny error reply when the quote fails", async () => {
    const { lines, sent } = await runAsUser(SENDER, async (instance) => {
      const logs = captureLogs();
      vi.spyOn(AgentCoordinator.prototype, "processWithPrimeFoo").mockResolvedValue({
        shouldRespond: true,
        content: "<p>Reply that must not go out without its quote</p>",
      });

      const send = mockBindingSend(instance, "error-reply");

      await instance.onEmail(createLoggingEmail({ date: null }));

      return { lines: logs, sent: send.mock.calls.map(([message]) => message) };
    });

    expect(lines.find((line) => line.message === "Quoted history build failed")).toMatchObject({
      level: "error",
      emailRef: WORKER_EMAIL_REF,
      quotedHistoryIncluded: false,
      quoteFailureReason: "quote_missing_date",
    });
    expect(lines.find((line) => line.message === "Email processing failed")).toMatchObject({
      errorName: "QuotedHistoryError",
      errorCode: "EMAIL_COMPOSITION_ERROR",
      sendAttempted: false,
    });
    expect(lines.at(-1)).toMatchObject({
      outcome: "error",
      reason: "quote_missing_date",
      errorReply: "sent",
    });
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toBe("Error Processing Email");
    expect(sent[0].text).toContain("face-planted");
    expect(sent[0].text).not.toContain("quote");
    expect(sent[0].text).not.toContain("Reply that must not go out");
    expectNoSensitiveContent(lines);
  });

  it.each([
    ["Wednesday, October 28, 2026 2:30 PM", "quoted_sent_no_record"],
    ["sometime on Wednesday", "quoted_sent_unparseable"],
  ])(
    "logs a fixed Sent zone reason for %j at error level and still replies",
    async (sentValue, reason) => {
      const body = [
        "Thanks",
        "",
        "From: CAF-GPT <agent@caf-gpt.com>",
        `Sent: ${sentValue}`,
        `To: Luffy <${SENDER}>`,
        `Subject: Re: ${SUBJECT}`,
      ].join("\n");

      const { lines, sent } = await runAsUser(SENDER, async (instance) => {
        const logs = captureLogs();

        const send = mockSuccessfulReply(
          instance,
          "<p>Reply</p>",
          "<structured-reply@caf-gpt.com>"
        );

        await instance.onEmail(
          createLoggingEmail({ body, headers: { "in-reply-to": "<unknown-reply@caf-gpt.com>" } })
        );

        return { lines: logs, sent: send.mock.calls.map(([message]) => message) };
      });

      expect(lines.find((line) => line.message === "Quoted Sent time zone not learned")).toEqual({
        level: "error",
        message: "Quoted Sent time zone not learned",
        emailRef: WORKER_EMAIL_REF,
        senderDomain: "forces.gc.ca",
        quoteSentZoneSource: "default",
        quoteSentLineFound: true,
        quoteSentReason: reason,
      });
      expect(lines.find((line) => line.message === "Inbound email reply accepted")).toMatchObject({
        quoteSentZoneSource: "default",
        quoteSentLineFound: true,
        quoteSentReason: reason,
        sentTimeRecorded: true,
      });
      expect(lines.at(-1)).toMatchObject({ outcome: "replied", reason: "reply_sent" });
      expect(sent).toHaveLength(1);
      expect(sent[0].text).toContain("Sent: October 28, 2026 11:29 AM");
      expectNoSensitiveContent(lines);
      const serialized = JSON.stringify(lines).toLowerCase();

      for (const forbidden of [
        "2:30",
        "october",
        "sometime",
        "unknown-reply",
        "structured-reply",
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
    }
  );

  it("logs only the learned source and offset when the user's quote matches our reply", async () => {
    const body = [
      "Merci",
      "",
      "De : CAF-GPT <agent@caf-gpt.com>",
      "Envoyé : mercredi 28 octobre 2026 14:30",
      `À : Luffy <${SENDER}>`,
      `Objet : RE: ${SUBJECT}`,
    ].join("\n");

    const lines = await runAsUser(SENDER, async (instance) => {
      const { recordReplySentTime } = await import("../../src/agents/utils/SentTimeZone");
      recordReplySentTime(
        instance.sql.bind(instance),
        "<earlier-reply@caf-gpt.com>",
        Date.parse("2026-10-28T17:30:30Z"),
        Date.now()
      );
      const logs = captureLogs();
      mockSuccessfulReply(instance, "<p>Reply</p>", "next-reply");
      await instance.onEmail(
        createLoggingEmail({ body, headers: { "in-reply-to": "<earlier-reply@caf-gpt.com>" } })
      );

      return logs;
    });

    expect(lines.some((line) => line.message === "Quoted Sent time zone not learned")).toBe(false);
    const accepted = lines.find((line) => line.message === "Inbound email reply accepted");
    expect(accepted).toMatchObject({
      quoteSentZoneSource: "learned",
      quoteSentOffsetMinutes: -180,
      quoteSentLineFound: true,
    });
    expect(accepted).not.toHaveProperty("quoteSentReason");
    expectNoSensitiveContent(lines);
    expect(JSON.stringify(lines).toLowerCase()).not.toContain("earlier-reply");
  });

  it("logs an error outcome with the error-reply status and no exception text", async () => {
    const lines = await runLogged(SENDER, async (instance) => {
      vi.spyOn(AgentCoordinator.prototype, "processWithPrimeFoo").mockRejectedValue(
        new Error(`AI failed for ${SENDER}: ${BODY}`)
      );
      mockBindingSend(instance, "error-reply");
      await instance.onEmail(createLoggingEmail({}));
    });

    expect(lines.find((line) => line.message === "Email processing failed")).toMatchObject({
      level: "error",
      errorName: "Error",
      sendAttempted: false,
    });
    expect(lines.at(-1)).toMatchObject({
      level: "error",
      outcome: "error",
      reason: "processing_failed",
      errorReply: "sent",
    });
    expect(JSON.stringify(lines)).not.toContain("AI failed");
    expectNoSensitiveContent(lines);
  });

  it("tags the Worker boundary Email routed line with the same emailRef and no address", async () => {
    const logs = captureLogs();
    const resolver = createUserAgentResolver(env);
    await resolver(
      createRoutingMessage(SENDER, {
        "message-id": MESSAGE_ID,
        subject: SUBJECT,
        [EMAIL_REF_HEADER]: WORKER_EMAIL_REF,
      }),
      env
    );

    const routed = logs.find((line) => line.message === "Email routed");
    expect(routed).toMatchObject({
      emailRef: WORKER_EMAIL_REF,
      senderDomain: "forces.gc.ca",
      receivingDomain: "caf-gpt.com",
    });
    expectNoSensitiveContent(logs);
  });

  it("gives emails without a Message-ID or Worker ref distinct emailRefs, never none", async () => {
    const refs = await runAsUser(SENDER, async (instance) => {
      const logs = captureLogs();

      const options = {
        subject: SUBJECT,
        body: BODY,
        headers: { "Auto-Submitted": "auto-replied" },
      };

      await instance.onEmail(createAgentEmail(SENDER, options));
      await instance.onEmail(createAgentEmail(SENDER, options));

      return logs
        .filter((line) => line.message === "Inbound email outcome")
        .map((line) => line.emailRef);
    });

    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatch(EMAIL_REF_PATTERN);
    expect(refs[1]).toMatch(EMAIL_REF_PATTERN);
    expect(refs[0]).not.toBe(refs[1]);
  });

  it("assigns one Worker emailRef per message and overwrites a sender-supplied ref header", async () => {
    const logs = captureLogs();
    const spoofedRef = "ffffffffffffffff";

    const message = createRoutingMessage("outsider.person@example.com", {
      "message-id": MESSAGE_ID,
      [EMAIL_REF_HEADER]: spoofedRef,
    });

    await worker.email(message, env, createExecutionContext());

    const ignored = logs.find((line) => line.message === "Email ignored - sender not authorized");
    const rejected = logs.find((line) => line.message === "Email rejected - no UserAgent route");
    expect(ignored?.emailRef).toMatch(EMAIL_REF_PATTERN);
    expect(ignored?.emailRef).not.toBe(spoofedRef);
    expect(rejected?.emailRef).toBe(ignored?.emailRef);
    expect(message.setReject).toHaveBeenCalledOnce();
    expect(JSON.stringify(logs)).not.toContain("outsider.person");
  });

  it("logs unauthorized senders by domain only", async () => {
    const logs = captureLogs();
    const resolver = createUserAgentResolver(env);
    await resolver(
      createRoutingMessage("outsider.person@example.com", { "message-id": MESSAGE_ID }),
      env
    );

    expect(logs[0]).toMatchObject({
      message: "Email ignored - sender not authorized",
      senderDomain: "example.com",
    });
    expect(JSON.stringify(logs)).not.toContain("outsider.person");
  });
});

/** Structured log payload captured from console. */
interface LoggedLine {
  message: string;
  [field: string]: LogFieldValue;
}

/** Field values emitted by Logger payloads. */
type LogFieldValue = string | number | boolean | null | undefined | string[];

/** Spies on console methods and collects structured log payloads in call order. */
function captureLogs(): LoggedLine[] {
  const lines: LoggedLine[] = [];

  for (const method of ["log", "warn", "error", "debug"] as const) {
    vi.spyOn(console, method).mockImplementation((payload: LoggedLine) => {
      lines.push(payload);
    });
  }

  return lines;
}

/** Captures the logs emitted by an action within a sender's Durable Object. */
function runLogged(sender: string, action: (instance: UserAgent) => Promise<void>) {
  return runAsUser(sender, async (instance) => {
    const logs = captureLogs();
    await action(instance);

    return logs;
  });
}

/** Asserts serialized logs omit the sender address, subject, body, and Message-ID. */
function expectNoSensitiveContent(lines: LoggedLine[]): void {
  const serialized = JSON.stringify(lines).toLowerCase();

  for (const secret of [
    SENDER,
    "luffy",
    SUBJECT,
    BODY,
    "private-message-id",
    "agent@caf-gpt.com",
  ]) {
    expect(serialized).not.toContain(secret.toLowerCase());
  }
}

/** Builds the logging suite's inbound fixture from the shared MIME builder. */
function createLoggingEmail(fields: Partial<AgentEmailOptions> = {}) {
  const email = createAgentEmail(SENDER, {
    subject: SUBJECT,
    body: BODY,
    messageId: MESSAGE_ID,
    ...fields,
  });

  // The Worker adds this header to the SDK envelope, not the raw MIME.
  email.headers.set(EMAIL_REF_HEADER, WORKER_EMAIL_REF);

  return email;
}
