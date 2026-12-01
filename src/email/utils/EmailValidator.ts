/**
 * src/email/utils/EmailValidator.ts
 *
 * Email validation utilities
 *
 * Top-level declarations:
 * - validateEmailContent: Validate email content
 * - isValidEmailAddress: Validate email address format using Zod
 * - hasControlCharacters: Detects unsafe header control characters
 * - isValidMessageId: Validates a strict practical Message-ID subset
 * - parseMessageIdList: Extracts valid Message-IDs from a References/In-Reply-To header value
 */

import { z } from "zod";
import type { ParsedEmailData } from "../types";

const MAX_EMAIL_BODY_LENGTH = 1_000_000;
const MAX_SUBJECT_LENGTH = 900;
const nonEmptyStringSchema = z.string().min(1);
const emailAddressSchema = z.string().email();

interface ValidationResult {
  isValid: boolean;
  errors: string[];
  warnings: string[];
}

/** Checks a parsed email for invalid fields and suspicious or unusual content. */
export function validateEmailContent(parsedEmail: ParsedEmailData): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  const { body, html } = parsedEmail;
  const hasTextBody = body && body.trim().length > 0;
  const hasHtmlBody = html && html.trim().length > 0;

  if (!parsedEmail.from) {
    errors.push("Missing sender address");
  } else if (!isValidEmailAddress(parsedEmail.from)) {
    errors.push(`Invalid sender email format: ${parsedEmail.from}`);
  }

  if (!parsedEmail.subject) {
    warnings.push("Missing email subject");
  } else if (hasControlCharacters(parsedEmail.subject)) {
    errors.push("Subject must be a single control-free line");
  } else if (parsedEmail.subject.length > MAX_SUBJECT_LENGTH) {
    errors.push("Subject exceeds safe single-line length");
  } else if (parsedEmail.subject.length > 200) {
    warnings.push("Subject line is unusually long");
  }

  if (!hasTextBody && !hasHtmlBody) {
    errors.push("Email body is empty");
  } else if (body && body.length > MAX_EMAIL_BODY_LENGTH) {
    errors.push("Email body exceeds size limit");
  } else if (html && html.length > MAX_EMAIL_BODY_LENGTH) {
    errors.push("Email HTML body exceeds size limit");
  }

  const combinedContent = `${body ?? ""}\n${html ?? ""}`.trim();

  if (combinedContent && SUSPICIOUS_PATTERNS.some((pattern) => pattern.test(combinedContent))) {
    warnings.push("Email contains potentially suspicious content");
  }

  if (parsedEmail.messageId && !isValidMessageId(parsedEmail.messageId)) {
    errors.push("Invalid Message-ID format");
  }

  if (parsedEmail.inReplyTo) {
    const ids = parseMessageIdList(parsedEmail.inReplyTo);

    if (
      hasControlCharacters(parsedEmail.inReplyTo) ||
      ids.length === 0 ||
      ids.join("") !== parsedEmail.inReplyTo.replaceAll(" ", "")
    ) {
      errors.push("Invalid In-Reply-To format");
    }
  }

  if (parsedEmail.references && hasControlCharacters(parsedEmail.references)) {
    errors.push("References contains control characters");
  }

  if (parsedEmail.date) {
    const now = new Date();
    const emailDate = new Date(parsedEmail.date);
    const daysDiff = (now.getTime() - emailDate.getTime()) / (1000 * 60 * 60 * 24);

    if (daysDiff > 30) {
      warnings.push("Email is more than 30 days old");
    } else if (daysDiff < -1) {
      warnings.push("Email date is in the future");
    }
  }

  return { isValid: errors.length === 0, errors, warnings };
}

/** Checks the full input length before validating the raw mailbox (no whitespace trimming). */
export function isValidEmailAddress(email: string): boolean {
  const parsed = nonEmptyStringSchema.safeParse(email);

  if (!parsed.success || parsed.data.length > 254) return false;

  return emailAddressSchema.safeParse(/<([^>]+)>/.exec(parsed.data)?.[1] ?? parsed.data).success;
}

/** Detects C0/DEL control characters that cannot safely appear in structured headers. */
export function hasControlCharacters(value: string): boolean {
  return Array.from(value).some(
    (character) => character.charCodeAt(0) <= 31 || character === "\x7f"
  );
}

const MESSAGE_ID_ATOM = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const MESSAGE_ID_LOCAL = `${MESSAGE_ID_ATOM}(?:\\.${MESSAGE_ID_ATOM})*`;
const MESSAGE_ID_LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";

const MESSAGE_ID_REGEX = new RegExp(
  `^<${MESSAGE_ID_LOCAL}@${MESSAGE_ID_LABEL}(?:\\.${MESSAGE_ID_LABEL})*>$`
);

/** Validates a strict ASCII dot-atom and hostname Message-ID subset. */
export function isValidMessageId(messageId: string): boolean {
  const parsed = nonEmptyStringSchema.safeParse(messageId);

  return (
    parsed.success &&
    messageId.length <= 998 &&
    messageId === messageId.trim() &&
    !hasControlCharacters(messageId) &&
    MESSAGE_ID_REGEX.test(messageId)
  );
}

/**
 * Extracts the valid Message-IDs from a References/In-Reply-To value, in order. Ids may be
 * separated by any whitespace or none (RFC 5322 makes the separator optional); a token that is
 * not wholly a valid Message-ID is dropped, never mined for an embedded one.
 * @param value - Raw header value
 */
export function parseMessageIdList(value: string | undefined): string[] {
  return (value ?? "").replace(/>\s*</g, "> <").split(/\s+/).filter(isValidMessageId);
}

const SUSPICIOUS_PATTERNS = [
  /\b(urgent|immediate|act now|limited time)\b/i,
  /\b(click here|download now|free money)\b/i,
  /\b(nigerian prince|lottery winner|inheritance)\b/i,
  /\b(phishing|malware|virus)\b/i,
];
