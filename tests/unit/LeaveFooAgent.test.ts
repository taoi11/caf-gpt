/**
 * tests/unit/LeaveFooAgent.test.ts
 *
 * Unit tests for LeaveFooAgent - leave policy research
 *
 * Tests:
 * - Leave policy document retrieval
 * - Question answering with policy context
 * - Error handling for missing documents and LLM failures
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockEnv } from "../mocks";
import { MockFetcher, MockR2Bucket } from "../mocks/cloudflare";

import { LeaveFooAgent } from "../../src/agents/sub-agents/LeaveFooAgent";
import { createConfig } from "../../src/config";

const mockGenerateText = vi.fn();

describe("LeaveFooAgent", () => {
  let agent: LeaveFooAgent;
  let mockBucket: MockR2Bucket;

  beforeEach(() => {
    mockGenerateText.mockReset();
    mockGenerateText.mockResolvedValue({ text: "Default response" });

    mockBucket = new MockR2Bucket();
    const mockAssets = new MockFetcher();

    const mockEnv = Object.assign(createMockEnv(), {
      R2_BUCKET: mockBucket,
      ASSETS: mockAssets,
    });

    const config = createConfig(mockEnv);

    mockAssets.setPrompt(
      "leave_foo_research",
      `# Leave Policy Research

Leave Policy Document:
{leave_policy}

User Question:
{user_input}

Provide a clear answer based on the policy document.`
    );

    mockBucket.seed(
      "leave/leave_policy_2025.md",
      `# Leave Policy 2025

## Annual Leave

Members are entitled to:
- 20 days annual leave per year
- Carry forward up to 5 days

## Medical Leave

- Sick leave as required with medical certificate
- Up to 3 days without certificate`
    );

    agent = new LeaveFooAgent(mockEnv, config, { generateText: mockGenerateText });
  });

  it.each([
    [
      "How many days of annual leave am I entitled to?",
      "According to the Leave Policy 2025, members are entitled to 20 days of annual leave per year.",
      "20 days of annual leave",
    ],
    [
      "How much sick leave can I take without a certificate?",
      "You can take up to 3 days of sick leave without a medical certificate.",
      "3 days",
    ],
    [
      "Can I carry forward unused leave?",
      "You can carry forward up to 5 days of annual leave to the next year.",
      "5 days",
    ],
  ])("answers %s", async (question, text, snippet) => {
    mockGenerateText.mockResolvedValueOnce({ text });

    expect(await agent.research({ question })).toContain(snippet);
    expect(mockGenerateText).toHaveBeenCalledTimes(1);
  });

  it("includes the policy document in the model call", async () => {
    await agent.research({ question: "What is the medical leave policy?" });

    const system = mockGenerateText.mock.lastCall?.[0]?.system;
    expect(system).toContain("Leave Policy 2025");
    expect(system).toContain("Medical Leave");
  });

  it.each(["", "   \n\t  "])("rejects a blank question (%j)", async (question) => {
    await expect(agent.research({ question })).rejects.toThrow("Empty research question");
    expect(mockGenerateText).not.toHaveBeenCalled();
  });

  it("fails without calling the model when the leave policy is missing", async () => {
    mockBucket.clear();

    await expect(agent.research({ question: "How much leave do I get?" })).rejects.toThrow(
      "Document not found"
    );
    expect(mockGenerateText).not.toHaveBeenCalled();
  });

  it.each([
    ["API connection failed", "AI SDK call failed"],
    ["Request timeout", "timed out"],
  ])("classifies %s", async (message, expected) => {
    mockGenerateText.mockRejectedValueOnce(new Error(message));

    await expect(agent.research({ question: "Test question" })).rejects.toThrow(expected);
  });

  it("accepts long questions", async () => {
    mockGenerateText.mockResolvedValueOnce({ text: "Answer" });

    expect(await agent.research({ question: "a".repeat(200) })).toBeDefined();
  });
});
