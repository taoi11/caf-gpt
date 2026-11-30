/**
 * tests/unit/EmailNormalizer.test.ts
 *
 * Unit tests for email address normalization
 *
 * Tests:
 * - Bare address lowercasing and trimming
 * - Display-name and angle-only form unwrapping
 * - Empty, null, and undefined inputs at the runtime boundary
 */

import { describe, expect, it } from "vitest";
import { normalizeEmailAddress } from "../../src/email/utils/EmailNormalizer";

describe("EmailNormalizer", () => {
  // Boundary inputs must fail closed to "" rather than throwing.
  it.each([
    ["  Luffy@Forces.GC.CA ", "luffy@forces.gc.ca"],
    ["Dhaliwal, Luffy <Luffy@Forces.GC.CA>", "luffy@forces.gc.ca"],
    ["<User@Domain.com>", "user@domain.com"],
    ["", ""],
    [null, ""],
    [undefined, ""],
  ])("normalizes %j to %j", (input, expected) => {
    expect(normalizeEmailAddress(input)).toBe(expected);
  });
});
