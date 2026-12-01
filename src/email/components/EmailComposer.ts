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

/** Caps each header value in model history so it cannot crowd out the inbound body. */
const HISTORY_HEADER_VALUE_MAX_CHARS = 256;

/** Formats a parsed inbound email for model history, with capped headers and unprefixed body. */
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
    `From: ${from.slice(0, HISTORY_HEADER_VALUE_MAX_CHARS)}`,
    `Sent: ${date ? date.toUTCString() : "Unknown date"}`,
    `To: ${to.join("; ").slice(0, HISTORY_HEADER_VALUE_MAX_CHARS)}`,
    ...(cc?.length ? [`Cc: ${cc.join("; ").slice(0, HISTORY_HEADER_VALUE_MAX_CHARS)}`] : []),
    `Subject: ${subject.slice(0, HISTORY_HEADER_VALUE_MAX_CHARS)}`,
    "",
    body || "",
  ].join("\n");
}
