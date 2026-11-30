/**
 * src/email/utils/QuotedSentLine.ts
 *
 * Reads the Outlook-style header block the user's client wrote above the message they replied
 * to, so CAF-GPT can learn the user's UTC offset from the zone-less Sent: line Outlook writes in
 * the user's local PC time. English (From/Sent/Date) and French (De/Envoyé/Date) labels, month
 * and day names are supported, in both the plain-text part and the HTML part converted to text.
 *
 * Top-level declarations:
 * - QUOTED_SENT_MIN_OFFSET_MINUTES / QUOTED_SENT_MAX_OFFSET_MINUTES: Range of real UTC offsets
 * - QUOTED_SENT_MAX_SKEW_MINUTES: Largest distance from a 15-minute offset still accepted as a match
 * - indexDateLabels: Indexes English and French date label aliases
 * - QuotedHeaderBlock: From and Sent values of the topmost quoted header block
 * - findTopQuotedHeader: Finds the topmost quoted From/Sent header block in an email body
 * - normalizeLine: Normalizes one body line (non-breaking spaces, quote and bold markers)
 * - LabelValue / labelValue: A header label's value, read inline or from the next line
 * - TrailingGroup / splitTrailingGroup: Splits a trailing <…> or (…) group off a From value
 * - isSelfAddressToken: Checks one bare or mailto: address token against CAF-GPT's addresses
 * - isSelfMailbox: Checks a mailbox, including a linked `mailto:addr (addr)`, against CAF-GPT's addresses
 * - isSelfQuotedSender: Checks whether a quoted From value is CAF-GPT itself
 * - parseOutlookSentLine: Parses an English or French Outlook Sent: value as wall-clock time
 * - learnSentOffset: Offset (minutes, 15-minute steps) between a quoted wall-clock time and the real send time
 */

/** Real UTC offsets run from UTC-12:00 to UTC+14:00. */
export const QUOTED_SENT_MIN_OFFSET_MINUTES = -12 * 60;
export const QUOTED_SENT_MAX_OFFSET_MINUTES = 14 * 60;

/**
 * Largest distance (minutes) between the raw quoted-minus-sent difference and the nearest
 * 15-minute offset still accepted as a match. Outlook drops seconds and clocks drift slightly;
 * anything further is not the same message.
 */
export const QUOTED_SENT_MAX_SKEW_MINUTES = 5;

/** Lines after a From label searched for its Sent label. */
const HEADER_WINDOW_LINES = 8;

/** Longest Sent: value parsed; real Outlook values are well under this. */
const SENT_VALUE_MAX_LENGTH = 80;

/** From and Sent values of the topmost quoted header block. */
export interface QuotedHeaderBlock {
  from: string;
  sent: string;
}

const FROM_LABEL = /^(?:from|de)\s*:\s*(.*)$/i;
const SENT_LABEL = /^(?:sent|date|envoy[ée])\s*:\s*(.*)$/i;

/** Indexes space-delimited date labels, with slash-delimited spellings sharing an index. */
function indexDateLabels(labels: string): ReadonlyMap<string, number> {
  return new Map(
    labels.split(" ").flatMap((group, index) => group.split("/").map((label) => [label, index]))
  );
}

const MONTHS = indexDateLabels(
  "january/janvier february/février/fevrier march/mars april/avril may/mai june/juin " +
    "july/juillet august/août/aout september/septembre october/octobre november/novembre december/décembre/decembre"
);

const WEEKDAYS = indexDateLabels(
  "sunday/dimanche monday/lundi tuesday/mardi wednesday/mercredi thursday/jeudi friday/vendredi saturday/samedi"
);

const WEEKDAY_PREFIX = /^([a-zà-ÿ]+)\.?,?\s+(.*)$/;

/** "October 28, 2026 11:29 AM" / "October 28, 2026 at 11:29" (Outlook English). */
const MONTH_FIRST =
  /^([a-zà-ÿ]+)\.?\s+(\d{1,2}),?\s+(\d{4}),?(?:\s+at)?\s+(\d{1,2}):(\d{2})(?:\s*([ap])\.?\s?m\.?)?$/;

/** "28 octobre 2026 11:29" / "1er mars 2026 à 9 h 05" / "28 October 2026 11:29" (French, en-GB). */
const DAY_FIRST =
  /^(\d{1,2})(?:er)?\s+([a-zà-ÿ]+)\.?,?\s+(\d{4}),?(?:\s+(?:at|à))?\s+(\d{1,2})(?:\s*h\s*|:)(\d{2})(?:\s*([ap])\.?\s?m\.?)?$/;

/** Normalizes one body line: non-breaking spaces, quote markers, and bold asterisks. */
function normalizeLine(line: string): string {
  return line
    .replace(/[\u00a0\u2007\u202f]/g, " ")
    .replace(/^[>\s]+/, "")
    .replace(/\*/g, "")
    .trim();
}

/** A header label's value and the line index it was read from. */
interface LabelValue {
  value: string;
  index: number;
}

/** Returns a label's value, taking the next non-empty line when the label stands alone. */
function labelValue(lines: string[], index: number, inline: string): LabelValue {
  if (inline.trim().length > 0) return { value: inline.trim(), index };

  for (let next = index + 1; next < lines.length && next <= index + 2; next++) {
    if (lines[next].length > 0) return { value: lines[next], index: next };
  }

  return { value: "", index };
}

/** Finds the topmost From/De with a nearby Sent/Envoyé/Date before the next From/De. */
export function findTopQuotedHeader(body: string): QuotedHeaderBlock | undefined {
  const lines = body.split(/\r?\n/).map(normalizeLine);

  for (let index = 0; index < lines.length; index++) {
    const fromMatch = FROM_LABEL.exec(lines[index]);

    if (!fromMatch) continue;
    const from = labelValue(lines, index, fromMatch[1]);
    const limit = Math.min(lines.length, from.index + 1 + HEADER_WINDOW_LINES);

    for (let next = from.index + 1; next < limit; next++) {
      if (FROM_LABEL.test(lines[next])) break;
      const sentMatch = SENT_LABEL.exec(lines[next]);

      if (sentMatch) {
        return { from: from.value, sent: labelValue(lines, next, sentMatch[1]).value };
      }
    }
  }

  return undefined;
}

/** A trailing `<…>` or `(…)` group split from the text before it. */
interface TrailingGroup {
  outer: string;
  inner: string;
}

/** Splits the final allowed bracketed group from a lowercase From value at the last opener. */
function splitTrailingGroup(value: string, openers: string): TrailingGroup | undefined {
  const opener = value.endsWith(">") ? "<" : value.endsWith(")") ? "(" : undefined;

  if (!opener || !openers.includes(opener)) return undefined;
  const start = value.lastIndexOf(opener);

  if (start === -1) return undefined;

  return { outer: value.slice(0, start).trim(), inner: value.slice(start + 1, -1).trim() };
}

/** Matches only a configured mailbox token, ignoring the mailto prefix and query. */
function isSelfAddressToken(token: string, selfAddresses: readonly string[]): boolean {
  const address = token.replace(/^mailto:/, "").replace(/\?.*$/, "");

  return selfAddresses.some((own) => address === own.toLowerCase());
}

/** For html-to-text’s linked mailbox pair, requires both halves to match our addresses. */
function isSelfMailbox(mailbox: string, selfAddresses: readonly string[]): boolean {
  const linked = splitTrailingGroup(mailbox, "(");

  if (linked) {
    return (
      isSelfAddressToken(linked.outer, selfAddresses) &&
      isSelfAddressToken(linked.inner, selfAddresses)
    );
  }

  return isSelfAddressToken(mailbox, selfAddresses);
}

/** Matches CAF-GPT’s display name or own mailbox (bare, angled, mailto, or linked). */
export function isSelfQuotedSender(from: string, selfAddresses: readonly string[]): boolean {
  const value = from.toLowerCase().trim();
  const group = splitTrailingGroup(value, "<(");
  const name = (group?.outer ?? value).replace(/["']/g, "").trim();

  if (name === "caf-gpt") return true;

  return isSelfMailbox(group?.inner ?? value, selfAddresses);
}

/** Returns wall-clock milliseconds as UTC for valid English/French Outlook Sent values. */
export function parseOutlookSentLine(value: string): number | undefined {
  if (value.length > SENT_VALUE_MAX_LENGTH) return undefined;

  let text = value.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();

  let weekday: number | undefined;
  const prefix = WEEKDAY_PREFIX.exec(text);

  if (prefix && WEEKDAYS.has(prefix[1])) {
    weekday = WEEKDAYS.get(prefix[1]);
    text = prefix[2];
  }

  const monthFirst = MONTH_FIRST.exec(text);
  const rest = monthFirst ?? DAY_FIRST.exec(text);

  if (!rest) return undefined;

  const month = MONTHS.get(rest[monthFirst ? 1 : 2]);
  const day = Number(rest[monthFirst ? 2 : 1]);
  const year = Number(rest[3]);
  let hour = Number(rest[4]);
  const minute = Number(rest[5]);
  const meridiem = rest[6];

  if (month === undefined || minute > 59) return undefined;

  if (meridiem) {
    if (hour < 1 || hour > 12) return undefined;
    hour = (hour % 12) + (meridiem === "p" ? 12 : 0);
  } else if (hour > 23) {
    return undefined;
  }

  const wallMs = Date.UTC(year, month, day, hour, minute);
  const check = new Date(wallMs);

  if (check.getUTCMonth() !== month || check.getUTCDate() !== day) return undefined;

  if (weekday !== undefined && check.getUTCDay() !== weekday) return undefined;

  return wallMs;
}

/** Learns a 15-minute rounded offset from quoted and real send times, with skew/range caps. */
export function learnSentOffset(quotedWallMs: number, sentAtMs: number): number | undefined {
  const rawMinutes = (quotedWallMs - sentAtMs) / 60_000;
  const offset = Math.round(rawMinutes / 15) * 15;

  if (Math.abs(rawMinutes - offset) > QUOTED_SENT_MAX_SKEW_MINUTES) return undefined;

  if (offset < QUOTED_SENT_MIN_OFFSET_MINUTES || offset > QUOTED_SENT_MAX_OFFSET_MINUTES) {
    return undefined;
  }

  return offset === 0 ? 0 : offset;
}
