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

      expect(first.llm.models.doadFoo.model).toBe(original);
      expect(createConfig().llm.models.leaveFoo.model).toBe(original);
      expect(createConfig().llm.models.primeFoo).not.toBe(first.llm.models.primeFoo);
    } finally {
      first.llm.models.leaveFoo.model = original;
    }
  });

  it("maps agents to the main, feedback-note, research and memory selections", () => {
    const { models } = createConfig().llm;

    expect(models.primeFoo.model).toBe("@cf/zai-org/glm-5.3");
    expect(models.paceFoo).toEqual(models.primeFoo);
    expect(models.paceFoo).not.toBe(models.primeFoo);
    expect(models.paceFoo.temperature).toBe(0);
    expect(models.leaveFoo.model).toBe("@cf/deepseek-ai/deepseek-v4.1-flash-1017");
    expect(models.doadFoo.model).toBe(models.leaveFoo.model);
    expect(models.qroFoo.model).toBe(models.leaveFoo.model);
    expect(models.memoryFoo.model).toBe("@cf/zai-org/glm-5.3");
  });
});
