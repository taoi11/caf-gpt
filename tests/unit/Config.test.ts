/**
 * tests/unit/Config.test.ts
 *
 * Unit tests for static application authorization configuration.
 *
 * Top-level declarations:
 * - createConfig test suite: Verifies the code-reviewed authorization policy
 */

import { describe, expect, it } from "vitest";
import { createConfig } from "../../src/config";
import { createMockEnv } from "../mocks";

describe("createConfig", () => {
  it("uses the code-reviewed authorization policy", () => {
    const config = createConfig();

    expect(config.authorization.authorizedDomains).toEqual(["forces.gc.ca"]);
    expect(config.authorization.authorizedEmails).toEqual([
      "luffy@luffy.email",
      "munshi@dhaliwal.info",
    ]);
  });

  it("does not allow a legacy runtime value to broaden authorization", () => {
    const legacyEnv = Object.assign(createMockEnv(), {
      AUTHORIZED_SENDERS: "evil.com,attacker@example.com",
    });

    const config = createConfig(legacyEnv);

    expect(config.authorization.authorizedDomains).toEqual(["forces.gc.ca"]);
    expect(config.authorization.authorizedEmails).toEqual([
      "luffy@luffy.email",
      "munshi@dhaliwal.info",
    ]);
  });

  it("isolates default model settings across agents and configurations", () => {
    const first = createConfig();
    const original = first.llm.models.leaveFoo.model;

    try {
      first.llm.models.leaveFoo.model = "fixture-model";

      expect(first.llm.models.paceFoo.model).toBe(original);
      expect(createConfig().llm.models.leaveFoo.model).toBe(original);
      expect(createConfig().llm.models.primeFoo).not.toBe(first.llm.models.primeFoo);
    } finally {
      first.llm.models.leaveFoo.model = original;
    }
  });
});
