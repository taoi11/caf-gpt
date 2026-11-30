/**
 * src/email/utils/EmailNormalizer.ts
 *
 * Email normalization utilities for consistent address handling
 *
 * Top-level declarations:
 * - normalizeEmailAddress: Normalizes email addresses for case-insensitive comparisons
 */

import { z } from "zod";

const emailInputSchema = z.string();

/** Trims/lowercases a bare or display-name email, returning empty for a non-string. */
export function normalizeEmailAddress(email?: string | null): string {
  const parsed = emailInputSchema.safeParse(email);

  if (!parsed.success) return "";

  return (/<([^>]+)>/.exec(parsed.data)?.[1] ?? parsed.data).toLowerCase().trim();
}
