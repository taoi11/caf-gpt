/**
 * tests/unit/PaceFooAgent.test.ts
 *
 * Unit tests for PaceFooAgent - feedback note generation
 *
 * Tests:
 * - Feedback note generation with different ranks
 * - Document retrieval from R2
 * - Error handling and timeouts
 * - LLM integration
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockEnv } from "../mocks";
import { MockR2Bucket } from "../mocks/cloudflare";

import { PaceFooAgent } from "../../src/agents/sub-agents/PaceFooAgent";
import { createConfig } from "../../src/config";

const mockGenerateText = vi.fn();

describe("PaceFooAgent", () => {
  let agent: PaceFooAgent;
  let mockBucket: MockR2Bucket;

  beforeEach(() => {
    mockGenerateText.mockReset();

    mockGenerateText.mockResolvedValue({
      text: "Default response",
    });

    mockBucket = new MockR2Bucket();
    const mockEnv = Object.assign(createMockEnv(), { R2_BUCKET: mockBucket });
    const config = createConfig(mockEnv);

    mockBucket.seed(
      "paceNote/cpl.md",
      `# CPL Competencies

## Leadership
- Demonstrates initiative
- Takes ownership of tasks

## Technical Skills
- Proficient in assigned role`
    );

    mockBucket.seed(
      "paceNote/mcpl.md",
      `# MCPL Competencies

## Leadership
- Supervises junior members
- Provides mentorship

## Technical Skills
- Advanced technical proficiency`
    );

    mockBucket.seed(
      "paceNote/examples.md",
      `# Example Feedback Notes

## Example 1
MCpl Smith demonstrated excellent leadership during Exercise MAPLE RESOLVE.

## Example 2
Cpl Jones showed initiative by completing additional training.`
    );

    agent = new PaceFooAgent(mockEnv, config, { generateText: mockGenerateText });
  });

  it.each([
    [
      "cpl",
      "Cpl Test volunteered to lead the logistics team during training",
      "Cpl Test demonstrated exceptional initiative during the training exercise by volunteering to lead the logistics team.",
      "initiative",
    ],
    [
      "mcpl",
      "MCpl Leader supervised the team during field exercise",
      "MCpl Leader effectively supervised the team during the field exercise.",
      "supervised",
    ],
  ])("generates a feedback note for %s", async (rank, context, body, snippet) => {
    const uppercaseRank = rank.toUpperCase();
    mockGenerateText.mockResolvedValueOnce({
      text: `## Feedback Note for ${uppercaseRank}\n\n${body}`,
    });

    const result = await agent.generateNote(rank, context);
    expect(result).toContain("Feedback Note");
    expect(result).toContain(uppercaseRank);
    expect(result).toContain(snippet);
    expect(mockGenerateText).toHaveBeenCalled();
  });

  it("requests a GLM feedback note through the Workers AI binding without tools", async () => {
    const env = Object.assign(createMockEnv(), { R2_BUCKET: mockBucket });

    const run = vi.fn().mockResolvedValue(
      Response.json({
        choices: [
          { finish_reason: "stop", message: { role: "assistant", content: "Feedback note" } },
        ],
      })
    );

    Object.assign(env.AI, { run });
    const pace = new PaceFooAgent(env, createConfig(env));

    await expect(pace.generateNote("cpl", "Led a training session")).resolves.toBe("Feedback note");
    expect(run).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith(
      "@cf/zai-org/glm-5.3",
      expect.objectContaining({ temperature: 0, reasoning_effort: "high", max_tokens: 16384 }),
      expect.objectContaining({ gateway: { id: "caf-gpt" }, returnRawResponse: true })
    );
    expect(run.mock.calls[0][1]).not.toHaveProperty("tools");
  });

  it("rejects unknown ranks before generation", async () => {
    await expect(agent.generateNote("unknown_rank", "Some context")).rejects.toThrow(
      "Unknown rank"
    );
    expect(mockGenerateText).not.toHaveBeenCalled();
  });

  it.each(["", "   \n\t  "])("rejects blank context (%j)", async (context) => {
    await expect(agent.generateNote("cpl", context)).rejects.toThrow("Empty context");
  });

  it.each(["cpl.md", "examples.md"])("rejects missing %s", async (file) => {
    await mockBucket.delete(`paceNote/${file}`);

    await expect(agent.generateNote("cpl", "Test context")).rejects.toThrow("Document not found");
  });

  it.each(["API Error", "Network error"])("classifies %s", async (error) => {
    mockGenerateText.mockRejectedValueOnce(new Error(error));

    await expect(agent.generateNote("cpl", "Test context")).rejects.toThrow("AI SDK call failed");
  });

  it("renders uppercase rank, competencies and examples in the prompt", async () => {
    mockGenerateText.mockResolvedValueOnce({ text: "Note" });
    await agent.generateNote("cpl", "Test context");

    expect(mockGenerateText).toHaveBeenCalledTimes(1);
    const system = mockGenerateText.mock.calls[0][0].system;
    expect(system).toContain("CPL");
    expect(system).toContain("Leadership");
    expect(system).toContain("Technical Skills");
    expect(system).toContain("Example Feedback Notes");
  });

  it("handles rank case insensitively", async () => {
    mockGenerateText.mockResolvedValueOnce({ text: "Feedback note" });

    for (const rank of ["CPL", "Cpl", "cpl", "CpL"]) {
      expect(await agent.generateNote(rank, "Test context")).toBeTruthy();
    }
  });
});
