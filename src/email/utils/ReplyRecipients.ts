/**
 * src/email/utils/ReplyRecipients.ts
 *
 * Outlook-style recipient selection for successful email replies
 *
 * Top-level declarations:
 * - ResolvedReplyRecipients: Ordered primary and carbon-copy recipients
 * - resolveReplyRecipients: Selects and filters reply-all recipients
 * - collectRecipients: Normalizes, filters and deduplicates candidate mailboxes in order
 * - isServiceAddress: Checks a mailbox against the service domain and configured identities
 * - isAuthorizedEmailAddress: Checks an address against the inbound authorization policy
 */

import type { AppConfig, AuthorizationConfig } from "../../config";
import { EmailValidationError } from "../../errors";
import type { ParsedEmailData } from "../types";
import { normalizeEmailAddress } from "./EmailNormalizer";
import { isValidEmailAddress } from "./EmailValidator";

const CAF_GPT_SERVICE_DOMAIN = "caf-gpt.com";
const MAX_TOTAL_RECIPIENTS = 50;

export interface ResolvedReplyRecipients {
  to: string[];
  cc: string[];
}

/** Selects valid Reply-To mailboxes, or From, and preserves Outlook-style reply-all order. */
export function resolveReplyRecipients(
  email: ParsedEmailData,
  config: AppConfig
): ResolvedReplyRecipients {
  const selfAddresses = new Set(
    [config.email.agentFromEmail, ...config.email.monitoredAddresses].flatMap((address) => {
      const normalized = normalizeEmailAddress(address);

      return normalized ? [normalized] : [];
    })
  );

  const replyTo = collectRecipients(email.replyTo, selfAddresses);
  const to = replyTo.length > 0 ? replyTo : collectRecipients([email.from], selfAddresses);

  if (to.length === 0) {
    throw new EmailValidationError("Successful reply requires a valid non-service mailbox");
  }

  const excluded = new Set([
    ...to,
    normalizeEmailAddress(email.envelopeFrom),
    normalizeEmailAddress(email.from),
  ]);

  const cc = collectRecipients([...email.to, ...email.cc], selfAddresses, excluded);

  if (to.length + cc.length > MAX_TOTAL_RECIPIENTS) {
    throw new EmailValidationError(
      `Successful reply exceeds the ${MAX_TOTAL_RECIPIENTS}-recipient service limit`
    );
  }

  return { to, cc };
}

/** Checks an address against exact email and domain inbound authorization rules. */
export function isAuthorizedEmailAddress(
  email: string,
  authorization: AuthorizationConfig
): boolean {
  const normalized = normalizeEmailAddress(email);

  if (!isValidEmailAddress(normalized)) {
    return false;
  }

  const authorizedEmails = new Set(
    authorization.authorizedEmails.map((address) => normalizeEmailAddress(address)).filter(Boolean)
  );

  if (authorizedEmails.has(normalized)) {
    return true;
  }

  const domain = normalized.slice(normalized.lastIndexOf("@") + 1);

  return authorization.authorizedDomains.some(
    (authorizedDomain) => domain === authorizedDomain.toLowerCase().trim()
  );
}

/** Returns valid, non-service mailboxes once each, preserving order and honoring exclusions. */
function collectRecipients(
  candidates: string[],
  selfAddresses: Set<string>,
  seen = new Set<string>()
): string[] {
  const addresses: string[] = [];

  for (const candidate of candidates) {
    const normalized = normalizeEmailAddress(candidate);

    if (
      !normalized ||
      !isValidEmailAddress(normalized) ||
      isServiceAddress(normalized, selfAddresses) ||
      seen.has(normalized)
    ) {
      continue;
    }

    seen.add(normalized);
    addresses.push(normalized);
  }

  return addresses;
}

/** Checks whether an address is a configured identity or belongs to CAF-GPT's service domain. */
function isServiceAddress(email: string, selfAddresses: Set<string>): boolean {
  const domain = email.slice(email.lastIndexOf("@") + 1);

  return domain === CAF_GPT_SERVICE_DOMAIN || selfAddresses.has(email);
}
