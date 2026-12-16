/**
 * tests/unit/MemoryFooAgent.test.ts
 * Memory decisions, input validation, and the real SDK's oversize repair loop.
 * - parseMemoryToolInput / setMockMemoryToolCall: Drive a validated decision in scripted tests
 * - toolCallResult: Build a real SDK step containing a memory tool call
 * - createRealLoopAgent: Wire a mock model to the real SDK
 */

import { generateText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { createMockEnv } from "../mocks";

import { MemoryFooAgent } from "../../src/agents/sub-agents/MemoryFooAgent";
import { createConfig } from "../../src/config";
import { MemoryUnchangedToolInputSchema, MemoryUpdateToolInputSchema } from "../../src/schemas";

type MemoryToolInput =
  z.input<typeof MemoryUpdateToolInputSchema> | z.input<typeof MemoryUnchangedToolInputSchema>;

const mockGenerateText = vi.fn();

const MOCK_USAGE = {
  inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 20, text: 20, reasoning: undefined },
};

/** Parse a scripted decision with the same schema the SDK uses. */
function parseMemoryToolInput(toolName: string, input: MemoryToolInput) {
  if (toolName === "update_memory") {
    return MemoryUpdateToolInputSchema.parse(input);
  }

  if (toolName === "leave_memory_unchanged") {
    return MemoryUnchangedToolInputSchema.parse(input);
  }

  throw new Error("Memory update model did not complete a recognized memory tool");
}

type MemoryToolExecute = (input: MemoryToolInput) => Promise<string>;

/** Execute a scripted decision on the configured memory tools. */
function setMockMemoryToolCall(toolName: string, input: MemoryToolInput = {}) {
  mockGenerateText.mockImplementationOnce(
    async (options: { tools: Record<string, { execute?: MemoryToolExecute }> }) => {
      const parsed = parseMemoryToolInput(toolName, input);
      const selected = options.tools[toolName];

      if (!selected?.execute) {
        throw new Error("Memory update model did not complete a recognized memory tool");
      }

      await selected.execute(parsed);

      return { text: "", toolCalls: [] };
    }
  );
}

/** Build one model step with a memory tool call. */
function toolCallResult(toolName: string, input: MemoryToolInput, toolCallId: string) {
  return {
    warnings: [],
    usage: MOCK_USAGE,
    finishReason: { unified: "tool-calls" as const, raw: undefined },
    content: [
      {
        type: "tool-call" as const,
        toolCallType: "function" as const,
        toolCallId,
        toolName,
        input: JSON.stringify(input),
      },
    ],
  };
}

/** Use the real SDK with a model that returns fixture steps. */
function createRealLoopAgent(
  mockEnv: ReturnType<typeof createMockEnv>,
  model: MockLanguageModelV3
): MemoryFooAgent {
  const config = createConfig(mockEnv);

  return new MemoryFooAgent(mockEnv, config, {
    createModel: () => model,
    generateText,
  });
}

describe("MemoryFooAgent", () => {
  let agent: MemoryFooAgent;
  let mockEnv: ReturnType<typeof createMockEnv>;

  beforeEach(() => {
    mockGenerateText.mockReset();
    mockGenerateText.mockImplementation(
      async (options: { tools: Record<string, { execute?: MemoryToolExecute }> }) => {
        await options.tools.leave_memory_unchanged?.execute?.({});

        return { text: "", toolCalls: [] };
      }
    );

    mockEnv = createMockEnv();
    const config = createConfig(mockEnv);
    agent = new MemoryFooAgent(mockEnv, config, { generateText: mockGenerateText });
  });

  it("should return updated memory when LLM provides new content", async () => {
    const newMemory = `The user is a Corporal in an infantry trade. They frequently ask about leave policy and prefer concise answers.`;

    setMockMemoryToolCall("update_memory", { content: newMemory });

    const result = await agent.updateMemory(
      "",
      "How much annual leave do I get?",
      "As a CAF member, you are entitled to 20 days of annual leave per year."
    );

    expect(result.updated).toBe(true);
    expect(result.content).toBe(newMemory);
  });

  it("should return unchanged when LLM indicates no new information", async () => {
    setMockMemoryToolCall("leave_memory_unchanged");

    const result = await agent.updateMemory(
      "Existing memory content",
      "Thanks for the info!",
      "You're welcome! Let me know if you have other questions."
    );

    expect(result.updated).toBe(false);
    expect(result.content).toBeUndefined();
  });

  it("should request a required memory tool call", async () => {
    setMockMemoryToolCall("leave_memory_unchanged");

    const result = await agent.updateMemory("Existing memory", "Hello", "Hi there!");

    expect(result.updated).toBe(false);
    const lastCall = mockGenerateText.mock.calls.at(-1)?.[0];
    expect(lastCall?.toolChoice).toBe("required");
    expect(Object.keys(lastCall?.tools ?? {})).toEqual(["update_memory", "leave_memory_unchanged"]);
  });

  it("should disable parallel Responses tool calls for an OpenAI memory override", async () => {
    const config = createConfig(mockEnv);
    config.llm.models.memoryFoo = { ...config.llm.models.memoryFoo, model: "openai/gpt-5.6-luna" };
    agent = new MemoryFooAgent(mockEnv, config, { generateText: mockGenerateText });
    setMockMemoryToolCall("update_memory", { content: "New memory content" });

    const result = await agent.updateMemory("", "Question", "Answer");

    expect(result.updated).toBe(true);
    expect(result.content).toBe("New memory content");
    const lastCall = mockGenerateText.mock.calls.at(-1)?.[0];
    expect(lastCall?.providerOptions).toMatchObject({
      openai: {
        forceReasoning: true,
        reasoningEffort: "high",
        store: false,
        parallelToolCalls: false,
      },
    });
  });

  it("rejects two native Workers AI memory decisions in one real SDK step", async () => {
    const run = vi.fn().mockResolvedValue(
      Response.json({
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: "update",
                  type: "function",
                  function: {
                    name: "update_memory",
                    arguments: JSON.stringify({ content: "First decision" }),
                  },
                },
                {
                  id: "leave",
                  type: "function",
                  function: {
                    name: "leave_memory_unchanged",
                    arguments: "{}",
                  },
                },
              ],
            },
          },
        ],
      })
    );

    Object.assign(mockEnv.AI, { run });

    const realAgent = new MemoryFooAgent(mockEnv, createConfig(mockEnv));

    await expect(realAgent.updateMemory("Memory", "Question", "Answer")).rejects.toThrow(
      "already recorded"
    );
    expect(run).toHaveBeenCalledOnce();
  });

  it("rejects a valid memory update mixed with an unsupported tool in the same SDK step", async () => {
    const valid = toolCallResult("update_memory", { content: "New narrative" }, "update");
    const unknown = toolCallResult("unregistered_memory_tool", {}, "unknown");

    const model = new MockLanguageModelV3({
      doGenerate: async () => ({ ...valid, content: [...valid.content, ...unknown.content] }),
    });

    const realAgent = createRealLoopAgent(mockEnv, model);

    await expect(
      realAgent.updateMemory("Original narrative", "Question", "Answer")
    ).rejects.toThrow("unsupported tool");
    expect(model.doGenerateCalls).toHaveLength(1);
  });

  it.each([
    ["update_memory", { content: " \n\t " }, MemoryUpdateToolInputSchema],
    ["leave_memory_unchanged", { content: "New narrative" }, MemoryUnchangedToolInputSchema],
  ])(
    "rejects invalid %s input at the schema and never returns a decision",
    async (name, input, schema) => {
      expect(schema.safeParse(input).success).toBe(false);

      const model = new MockLanguageModelV3({
        doGenerate: async () => toolCallResult(name, input, crypto.randomUUID()),
      });

      const realAgent = createRealLoopAgent(mockEnv, model);

      await expect(
        realAgent.updateMemory("Original narrative", "Question", "Answer")
      ).rejects.toThrow("did not complete a recognized memory tool");
    }
  );

  it("rejects oversize then valid memory tool calls in one real SDK step", async () => {
    const first = toolCallResult("update_memory", { content: "x".repeat(8001) }, "oversize");
    const second = toolCallResult("leave_memory_unchanged", {}, "unchanged");

    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        ...first,
        content: [...first.content, ...second.content],
      }),
    });

    const realAgent = createRealLoopAgent(mockEnv, model);

    await expect(realAgent.updateMemory("Memory", "Question", "Answer")).rejects.toThrow(
      "already recorded"
    );
  });

  it.each([
    ["empty email", "", "Reply"],
    ["blank email", "   \n\t  ", "Reply"],
    ["empty reply", "User email content", ""],
  ])("skips memory analysis on %s", async (_scenario, email, reply) => {
    expect((await agent.updateMemory("Memory", email, reply)).updated).toBe(false);
    expect(mockGenerateText).not.toHaveBeenCalled();
  });

  it("should handle LLM API errors gracefully", async () => {
    mockGenerateText.mockRejectedValueOnce(new Error("API Error"));

    await expect(agent.updateMemory("Memory", "Question", "Answer")).rejects.toThrow("API Error");
  });

  it("should handle malformed LLM response gracefully", async () => {
    mockGenerateText.mockImplementationOnce(async () => ({ text: "", toolCalls: [] }));

    await expect(agent.updateMemory("Memory", "Question", "Answer")).rejects.toThrow(
      "recognized memory tool"
    );
  });

  it("should handle invalid update memory content gracefully", async () => {
    setMockMemoryToolCall("update_memory", { content: "" });

    await expect(agent.updateMemory("Memory", "Question", "Answer")).rejects.toThrow();
  });

  it("should handle multiline memory content", async () => {
    const multilineMemory = `Paragraph 1: The user is a Sergeant.

Paragraph 2: They frequently ask about leave policy.

Paragraph 3: Currently focused on deployment preparation.`;

    setMockMemoryToolCall("update_memory", { content: multilineMemory });

    const result = await agent.updateMemory("", "Question", "Answer");

    expect(result.updated).toBe(true);
    expect(result.content).toBe(multilineMemory);
  });

  it("should use empty memory placeholder for new users", async () => {
    setMockMemoryToolCall("leave_memory_unchanged");

    await agent.updateMemory("", "Question", "Answer");

    const calls = mockGenerateText.mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    const lastCall = calls[calls.length - 1][0];
    const capturedContent = (lastCall.system || "") + (lastCall.prompt || "");
    expect(capturedContent).toContain("No prior interaction history");
  });

  it.each([
    [
      "update with a shorter narrative",
      toolCallResult("update_memory", { content: "a".repeat(8000) }, "repaired"),
      { updated: true, content: "a".repeat(8000) },
    ],
    [
      "leave unchanged",
      toolCallResult("leave_memory_unchanged", {}, "unchanged"),
      { updated: false },
    ],
  ])(
    "repairs an oversize tool error on the next step: %s",
    async (_scenario, nextStep, expected) => {
      const oversize = toolCallResult("update_memory", { content: "a".repeat(8001) }, "oversize");
      let step = 0;

      const model = new MockLanguageModelV3({
        doGenerate: async () => (step++ === 0 ? oversize : nextStep),
      });

      const realAgent = createRealLoopAgent(mockEnv, model);

      expect(await realAgent.updateMemory("Memory", "Question", "Answer")).toEqual(expected);
      expect(model.doGenerateCalls).toHaveLength(2);
    }
  );

  it("stops after three consecutive oversize tool errors", async () => {
    let step = 0;

    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        step += 1;

        return toolCallResult("update_memory", { content: "a".repeat(8001) }, `oversize-${step}`);
      },
    });

    const realAgent = createRealLoopAgent(mockEnv, model);

    await expect(realAgent.updateMemory("Memory", "Question", "Answer")).rejects.toThrow(
      "recognized memory tool"
    );
    expect(model.doGenerateCalls).toHaveLength(3);
  });

  it.each(["A12345678", "a12 345 678"])(
    "rejects a service number and accepts a clean rewrite (%s)",
    async (number) => {
      const content = "Submitted a leave request.";
      let step = 0;

      const model = new MockLanguageModelV3({
        doGenerate: async () =>
          step++ === 0
            ? toolCallResult("update_memory", { content: `Service number: (${number}).` }, "first")
            : toolCallResult("update_memory", { content }, "rewritten"),
      });

      const result = await createRealLoopAgent(mockEnv, model).updateMemory("Memory", "Q", "A");

      expect(result).toEqual({ updated: true, content });
      expect(model.doGenerateCalls).toHaveLength(2);
      expect(JSON.stringify(model.doGenerateCalls[1].prompt)).toContain(
        "Rewrite the full narrative without service numbers"
      );
    }
  );

  it("never returns a memory update if all three submissions contain a service number", async () => {
    let step = 0;

    const model = new MockLanguageModelV3({
      doGenerate: async () =>
        toolCallResult("update_memory", { content: "Service number A12 345 678" }, `bad-${++step}`),
    });

    const agent = createRealLoopAgent(mockEnv, model);

    await expect(agent.updateMemory("Memory", "Q", "A")).rejects.toThrow("recognized memory tool");
    expect(model.doGenerateCalls).toHaveLength(3);
  });

  it("does not mistake longer identifiers or dates for modern service numbers", async () => {
    const content = "References BA12345678, A123456789 and 12345678. Training starts 2026-02-18.";

    const model = new MockLanguageModelV3({
      doGenerate: async () => toolCallResult("update_memory", { content }, "valid"),
    });

    await expect(
      createRealLoopAgent(mockEnv, model).updateMemory("Memory", "Q", "A")
    ).resolves.toEqual({
      updated: true,
      content,
    });
  });

  it("completes a valid first tool call in one real SDK step", async () => {
    const model = new MockLanguageModelV3({
      doGenerate: async () =>
        toolCallResult("update_memory", { content: "Valid memory" }, "valid-first"),
    });

    const realAgent = createRealLoopAgent(mockEnv, model);

    const result = await realAgent.updateMemory("Memory", "Question", "Answer");

    expect(result).toEqual({ updated: true, content: "Valid memory" });
    expect(model.doGenerateCalls).toHaveLength(1);
  });
});
