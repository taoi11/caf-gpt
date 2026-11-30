/**
 * src/email/components/EmailComposer.ts
 *
 * Formats an inbound email as a plain-text thread-history block for model context. The block
 * is stored per thread (agents/utils/ThreadHistory) and is never written into reply bodies.
 *
 * Top-level declarations:
 * - formatQuotedContent: Format an inbound email as an attributed history block
 */

import type { ParsedEmailData } from "../types";

/** Formats a parsed inbound email for model history, with a UTC date and unprefixed body. */
export function formatQuotedContent({
  from,
  date,
  to,
  cc,
  subject,
  body,
}: ParsedEmailData): string {
  return [
    "",
    "",
    "________________________________",
    `From: ${from}`,
    `Sent: ${date ? date.toUTCString() : "Unknown date"}`,
    `To: ${to.join("; ")}`,
    ...(cc?.length ? [`Cc: ${cc.join("; ")}`] : []),
    `Subject: ${subject}`,
    "",
    body || "",
  ].join("\n");
}
