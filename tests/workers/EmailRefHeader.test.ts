/**
 * tests/workers/EmailRefHeader.test.ts — Delegation and header isolation in the inbound email wrapper.
 */

import { EmailMessage } from "cloudflare:email";
import { describe, expect, it } from "vitest";
import { EMAIL_REF_HEADER } from "../../src/email/utils/LogRedaction";
import { withEmailRefHeader } from "../../src/index";
import { createRoutingMessage } from "./fixtures";

const SENDER = "test@forces.gc.ca";
const EMAIL_REF = "0123456789abcdef";

// Assert the production wrapper directly; the SDK serializes the message before DO handoff.
describe("withEmailRefHeader", () => {
  it.each([true, false])(
    "preserves forwarding capability (%s) and delegates forward",
    async (capability) => {
      const original = createRoutingMessage(
        SENDER,
        { [EMAIL_REF_HEADER]: "sender-value" },
        capability
      );

      const wrapped = withEmailRefHeader(original, EMAIL_REF);
      const headers = new Headers({ "X-Test": "forwarded" });
      const receipt = { messageId: "forwarded-message" };
      const failure = new Error("Forwarding blocked by platform");
      const delivery = capability ? Promise.resolve(receipt) : Promise.reject(failure);

      original.forward.mockReturnValueOnce(delivery);

      expect(wrapped.headers.get(EMAIL_REF_HEADER)).toBe(EMAIL_REF);
      expect(original.headers.get(EMAIL_REF_HEADER)).toBe("sender-value");
      expect(wrapped.raw).toBe(original.raw);

      const forwarded = wrapped.forward("destination@example.test", headers);
      await (capability
        ? expect(forwarded).resolves.toBe(receipt)
        : expect(forwarded).rejects.toBe(failure));

      expect(wrapped.canBeForwarded).toBe(capability);
      expect(forwarded).toBe(delivery);
      expect(original.forward.mock.contexts[0]).toBe(original);
      expect(original.forward.mock.calls[0]?.[0]).toBe("destination@example.test");
      expect(original.forward.mock.calls[0]?.[1]).toBe(headers);
    }
  );

  it("delegates raw and structured replies to the original message", async () => {
    const original = createRoutingMessage(SENDER);
    const wrapped = withEmailRefHeader(original, EMAIL_REF);
    const raw = new EmailMessage(original.to, SENDER, "Subject: Reply\r\n\r\nRaw body");
    const builder: EmailReplyMessageBuilder = { from: original.to, subject: "Reply", text: "Body" };
    const receipt = { messageId: "reply-id" };
    const sent = Promise.resolve(receipt);
    const failure = new Error("Reply rejected by platform");
    original.reply.mockReturnValueOnce(sent).mockRejectedValueOnce(failure);

    const rawReply = wrapped.reply(raw);
    const structuredReply = wrapped.reply(builder);
    await expect(structuredReply).rejects.toBe(failure);

    expect(rawReply).toBe(sent);
    expect(structuredReply).toBe(original.reply.mock.results[1]?.value);
    expect(original.reply).toHaveBeenCalledTimes(2);
    expect(original.reply.mock.contexts[0]).toBe(original);
    expect(original.reply.mock.contexts[1]).toBe(original);
    expect(original.reply.mock.calls[0]?.[0]).toBe(raw);
    expect(original.reply.mock.calls[1]?.[0]).toBe(builder);
    expect(await rawReply).toBe(receipt);
  });
});
