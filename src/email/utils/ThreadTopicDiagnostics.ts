/**
 * src/email/utils/ThreadTopicDiagnostics.ts
 *
 * Content-free conversation-topic diagnostics for the reply-accepted log
 *
 * Exchange falls back to the conversation topic when it does not use the Thread-Index GUID, and its
 * MIME reader derives that topic from Subject and Thread-Topic (MS-OXCMAIL 2.2.3.2.6.3). A tag
 * prepended to the subject (e.g. "[EXTERNAL] Re: ...") defeats subject normalization, so Exchange
 * keeps the Thread-Topic when the subject ends with it. A normalizable subject ("Re: ...") whose
 * remainder differs from the topic may not keep it, depending on header order.
 * threadTopicMatches is true only when every header order keeps the Thread-Topic, and
 * subjectHasTag records a tag either way. Neither logs a value.
 *
 * Top-level declarations:
 * - ThreadTopicDiagnostics: Boolean-only topic diagnostics
 * - hasSubjectTag: Whether a subject carries a gateway-style tag in its leading prefixes
 * - decodeTopicHeader: Decodes RFC 2047 encoded words in a raw Thread-Topic header value
 * - normalizeTopic: Comparison form of a topic (whitespace collapsed, uppercased)
 * - keepsThreadTopic: Whether Exchange keeps the Thread-Topic for a subject in every header order
 * - describeThreadTopic: Builds the diagnostics from inbound headers and subject
 */

import { decodeWords } from "postal-mime";

/** Boolean-only topic diagnostics; never carries header or subject values. */
export interface ThreadTopicDiagnostics {
  /** The inbound email had a non-blank Thread-Topic header. */
  threadTopicPresent: boolean;
  /**
   * Exchange keeps the inbound Thread-Topic as the conversation topic whatever the MIME header
   * order: the normalized subject equals it, or a subject Exchange cannot normalize ends with it.
   * False without an inbound topic, and false when the outcome would depend on header order.
   */
  threadTopicMatches: boolean;
  /** The inbound subject has a bracketed or CAUTION:/EXTERNAL:-style tag before or after Re:/FW:. */
  subjectHasTag: boolean;
}

/** One leading reply or forward prefix: "Re:", "RE[2]:", "FW:", "Fwd:", "AW:", "WG:", "TR:", ... */
const REPLY_OR_FORWARD_PREFIX = /^\s*(?:re|aw|sv|antw|fw|fwd|wg|tr|rv|vs)\s*(?:\[\d+\])?\s*:\s*/i;

/** A short bracketed token, e.g. "[EXTERNAL]", "[外部]"; a tag needs a letter, so "[2]" is not one. */
const BRACKETED_TOKEN = /^\s*\[([^\]\r\n]{1,64})\]/;
const LETTER = /\p{L}/u;

/** A warning-word prefix such as "CAUTION:", "EXTERNAL -", "*EXTERNAL*". */
const WARNING_PREFIX =
  /^\s*\*?\s*(?:caution|external|ext|warning|suspicious|suspect|spam|phish(?:ing)?)(?:\s*:|\s*\*|\s+-\s)/i;

/** Bounds the prefix scan; real subjects carry only a few stacked prefixes. */
const MAX_PREFIX_TOKENS = 10;

/** Detects gateway tags in the bounded leading prefix chain, before or after Re:/FW:. */
export function hasSubjectTag(subject: string): boolean {
  let rest = subject;

  for (let step = 0; step < MAX_PREFIX_TOKENS; step++) {
    const bracketed = BRACKETED_TOKEN.exec(rest);

    if ((bracketed && LETTER.test(bracketed[1])) || WARNING_PREFIX.test(rest)) return true;

    const prefix = REPLY_OR_FORWARD_PREFIX.exec(rest);

    if (!prefix) return false;
    rest = rest.slice(prefix[0].length);
  }

  return false;
}

/** Exchange subject prefix: 1-3 characters other than colon, blank or digit, a colon, blanks. */
const EXCHANGE_SUBJECT_PREFIX = /^[^:\s0-9]{1,3}: */;

/** Decodes RFC 2047 words; leaves malformed values raw. */
function decodeTopicHeader(value: string): string {
  try {
    return decodeWords(value);
  } catch {
    return value;
  }
}

/** Trims, collapses whitespace, and uppercases for Exchange topic comparison. */
function normalizeTopic(topic: string): string {
  return topic.replace(/\s+/g, " ").trim().toUpperCase();
}

/** Checks every header order per MS-OXCMAIL: strip one prefix and compare, else test suffix. */
function keepsThreadTopic(subject: string, normalizedTopic: string): boolean {
  const prefix = EXCHANGE_SUBJECT_PREFIX.exec(subject);

  return prefix
    ? normalizeTopic(subject.slice(prefix[0].length)) === normalizedTopic
    : normalizeTopic(subject).endsWith(normalizedTopic);
}

/** Reports three topic booleans without logging any headers or subject text. */
export function describeThreadTopic(
  headers: Record<string, string> | undefined,
  subject: string
): ThreadTopicDiagnostics {
  const rawTopic = headers?.["thread-topic"] ?? "";
  const threadTopicPresent = rawTopic.trim().length > 0;
  const inboundTopic = normalizeTopic(decodeTopicHeader(rawTopic));

  return {
    threadTopicPresent,
    threadTopicMatches:
      threadTopicPresent && inboundTopic.length > 0 && keepsThreadTopic(subject, inboundTopic),
    subjectHasTag: hasSubjectTag(subject),
  };
}
