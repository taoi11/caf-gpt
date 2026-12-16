/**
 * tests/unit/AgentCoordinator.test.ts
 *
 * Unit tests for Prime Foo coordinator failure logging
 *
 * Top-level declarations:
 * - AgentCoordinator failure logging suite: Verifies safe AI API metadata classification
 * - Prime Foo tool error mapping suite: Verifies tool failures reach the reply boundary honestly
 * - Prime Foo fail-loudly suite: Verifies a failed tool call ends generation after one step
 */

import { createOpenAI } from "@ai-sdk/openai";
import { APICallError, generateText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMockEnv } from "../mocks";
import { MockFetcher, MockR2Bucket } from "../mocks/cloudflare";

import { AgentCoordinator, toPrimeFooToolError } from "../../src/agents/AgentCoordinator";
import {
  DoadFooAgent,
  LeaveFooAgent,
  PaceFooAgent,
  QroFooAgent,
} from "../../src/agents/sub-agents";
import { createConfig } from "../../src/config";
import {
  AgentAPIError,
  AgentValidationError,
  StorageConnectionError,
  StorageNotFoundError,
} from "../../src/errors";
import { Logger } from "../../src/Logger";

const mockGenerateText = vi.fn();
const testModel = createOpenAI({ apiKey: "unused" }).responses("test");
const createTestModel = vi.fn(() => testModel);

/** Create Prime Foo with either a scripted SDK result or a real SDK mock model. */
function makeCoordinator(model?: MockLanguageModelV3) {
  const env = createMockEnv();

  return AgentCoordinator.create(
    env,
    createConfig(env),
    model
      ? { createModel: () => model, generateText }
      : { createModel: createTestModel, generateText: mockGenerateText }
  );
}

describe("AgentCoordinator failure logging", () => {
  beforeEach(() => {
    mockGenerateText.mockReset();
  });

  it("passes ZDR-safe Responses options for an OpenAI Prime Foo override", async () => {
    mockGenerateText.mockResolvedValueOnce({ text: "answer", steps: [] });
    const testEnv = createMockEnv();

    const config = createConfig(testEnv);
    config.llm.models.primeFoo = { ...config.llm.models.primeFoo, model: "openai/gpt-5.6-terra" };

    const coordinator = await AgentCoordinator.create(testEnv, config, {
      createModel: createTestModel,
      generateText: mockGenerateText,
    });

    await expect(coordinator.processWithPrimeFoo("safe context")).resolves.toMatchObject({
      content: expect.stringContaining("answer"),
      shouldRespond: true,
    });

    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        providerOptions: {
          openai: {
            forceReasoning: true,
            reasoningEffort: "high",
            store: false,
          },
        },
      })
    );
  });

  it("logs only safe API call status metadata for AI_APICallError", async () => {
    const sensitiveValue = "sensitive prompt and response content";

    const apiError = new APICallError({
      message: sensitiveValue,
      url: "https://gateway.example/sensitive-model-id",
      requestBodyValues: { prompt: sensitiveValue },
      statusCode: 503,
      responseHeaders: { "x-sensitive": sensitiveValue },
      responseBody: sensitiveValue,
      cause: new Error(sensitiveValue),
      isRetryable: true,
    });

    mockGenerateText.mockRejectedValueOnce(apiError);
    const loggerError = vi.spyOn(Logger.getInstance(), "error");
    const coordinator = await makeCoordinator();

    await expect(coordinator.processWithPrimeFoo("safe context")).rejects.toBe(apiError);

    const failureCall = loggerError.mock.calls.find(
      ([message]) => message === "Prime_foo processing failed"
    );

    expect(failureCall).toBeDefined();
    expect(failureCall?.[1]).toEqual({
      processingTime: expect.any(Number),
      errorName: "AI_APICallError",
      statusCode: 503,
      isRetryable: true,
    });
    expect(JSON.stringify(failureCall)).not.toContain(sensitiveValue);
    expect(JSON.stringify(failureCall)).not.toContain("sensitive-model-id");
  });

  it("does not add API call status metadata to a non-APICallError", async () => {
    const ordinaryError = Object.assign(new Error("ordinary sensitive failure"), {
      statusCode: 418,
      isRetryable: false,
    });

    mockGenerateText.mockRejectedValueOnce(ordinaryError);
    const loggerError = vi.spyOn(Logger.getInstance(), "error");
    const coordinator = await makeCoordinator();

    await expect(coordinator.processWithPrimeFoo("safe context")).rejects.toBe(ordinaryError);

    const failureCall = loggerError.mock.calls.find(
      ([message]) => message === "Prime_foo processing failed"
    );

    expect(failureCall).toBeDefined();
    expect(failureCall?.[1]).toEqual({
      processingTime: expect.any(Number),
      errorName: "Error",
    });
    expect(failureCall?.[1]).not.toHaveProperty("statusCode");
    expect(failureCall?.[1]).not.toHaveProperty("isRetryable");
  });
});

describe("Prime Foo tool error mapping", () => {
  beforeEach(() => {
    mockGenerateText.mockReset();
  });

  it("passes app errors through so the reply names the real cause", () => {
    const storage = new StorageConnectionError("r2 down");

    const readFailure = new AgentValidationError(
      "DOAD policy model did not successfully read any documents"
    );

    expect(toPrimeFooToolError(storage)).toBe(storage);
    expect(toPrimeFooToolError(readFailure)).toBe(readFailure);
  });

  it("maps Workers AI binding failures to AgentAPIError", () => {
    for (const name of ["InferenceUpstreamError", "AiInternalError"]) {
      const upstream = new Error("5006: bad input");
      upstream.name = name;
      expect(toPrimeFooToolError(upstream)).toBeInstanceOf(AgentAPIError);
    }
  });

  it("keeps unknown tool failures as AgentValidationError", () => {
    expect(toPrimeFooToolError(new TypeError("boom"))).toBeInstanceOf(AgentValidationError);
    expect(toPrimeFooToolError("not an error")).toBeInstanceOf(AgentValidationError);
  });

  it("maps a real provider-wrapped outage from indexed research to AgentAPIError", async () => {
    const assets = new MockFetcher();
    assets.setPrompt("doad_foo_tool_reader", "Use the index: {doad_table}");
    const bucket = new MockR2Bucket();
    bucket.seed("doad/index_v2.md", "| 101 | Policy | first.md |");
    const env = Object.assign(createMockEnv(), { ASSETS: assets, R2_BUCKET: bucket });

    const bindingError = Object.assign(new Error("9999: fixture outage"), {
      name: "InferenceUpstreamError",
    });

    const run = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: "research-1",
                    type: "function",
                    function: {
                      name: "batch_research",
                      arguments: JSON.stringify({ doad_queries: ["Which policy?"] }),
                    },
                  },
                ],
              },
            },
          ],
        })
      )
      .mockRejectedValue(bindingError);

    Object.assign(env.AI, { run });
    // Pin Prime Foo to Workers AI so both calls exercise the binding path this test covers.
    const config = createConfig(env);
    config.llm.models.primeFoo = { ...config.llm.models.primeFoo, model: "@cf/zai-org/glm-5.3" };
    const coordinator = await AgentCoordinator.create(env, config);

    await expect(coordinator.processWithPrimeFoo("Research policy")).rejects.toThrow(AgentAPIError);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("rethrows the tool's own StorageError instead of a generic validation error", async () => {
    const storage = new StorageNotFoundError("Document not found");
    mockGenerateText.mockResolvedValueOnce({
      text: "",
      steps: [{ content: [{ type: "tool-error", toolName: "batch_research", error: storage }] }],
    });
    const coordinator = await makeCoordinator();

    await expect(coordinator.processWithPrimeFoo("safe context")).rejects.toBe(storage);
  });
});

describe("Prime Foo configuration", () => {
  it("does not call the SDK on whitespace-only context", async () => {
    const coordinator = await makeCoordinator();

    await expect(coordinator.processWithPrimeFoo(" ")).resolves.toEqual({
      content: "",
      shouldRespond: false,
    });
    expect(mockGenerateText).not.toHaveBeenCalled();
  });

  it("preserves ordered research sections, feedback delegation, and memory context", async () => {
    vi.spyOn(LeaveFooAgent.prototype, "research").mockResolvedValue("Leave answer");
    vi.spyOn(DoadFooAgent.prototype, "research").mockResolvedValue("DOAD answer");
    vi.spyOn(QroFooAgent.prototype, "research").mockResolvedValue("QR&O answer");
    const feedback = vi.spyOn(PaceFooAgent.prototype, "generateNote").mockResolvedValue("Feedback");

    mockGenerateText.mockImplementationOnce(async ({ system, tools }) => {
      expect(system).toContain("<memory>\nPrivate fixture memory\n</memory>");

      const batch = await tools.batch_research.execute({
        leave_queries: ["Leave?"],
        doad_queries: ["DOAD?"],
        qro_queries: ["QR&O?"],
      });

      expect(batch).toBe(
        '=== Leave Policy Research ===\n\nQuery 1: "Leave?"\nAnswer: Leave answer\n\n=== DOAD Policy Research ===\n\nQuery 1: "DOAD?"\nAnswer: DOAD answer\n\n=== QR&O Policy Research ===\n\nQuery 1: "QR&O?"\nAnswer: QR&O answer\n'
      );
      expect(await tools.generate_feedback_note.execute({ rank: "wo", context: "Example" })).toBe(
        "Feedback"
      );

      return { text: "Answer", steps: [] };
    });

    const coordinator = await makeCoordinator();
    await expect(
      coordinator.processWithPrimeFoo("Safe context", "Private fixture memory")
    ).resolves.toMatchObject({ shouldRespond: true });
    expect(feedback).toHaveBeenCalledWith("wo", "Example");
  });
});

describe("Prime Foo fail-loudly on tool errors", () => {
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };

  /** One model step that asks for batch_research with a DOAD question. */
  function researchStep(queries = ["What does the DOAD say?"]) {
    return {
      content: [
        {
          type: "tool-call" as const,
          toolCallId: `call-${crypto.randomUUID()}`,
          toolName: "batch_research",
          input: JSON.stringify({ doad_queries: queries }),
        },
      ],
      finishReason: { unified: "tool-calls" as const, raw: undefined },
      usage,
      warnings: [],
    };
  }

  /** One terminal model step, with the selected text and SDK finish reason. */
  function answerStep(text: string, unified: "stop" | "length" | "content-filter" = "stop") {
    return {
      content: [{ type: "text" as const, text }],
      finishReason: { unified, raw: undefined },
      usage,
      warnings: [],
    };
  }

  /** Replays steps from the first element; an unplanned continuation fails. */
  function scriptedModel(...steps: Awaited<ReturnType<MockLanguageModelV3["doGenerate"]>>[]) {
    const doGenerate = vi.fn<MockLanguageModelV3["doGenerate"]>();
    doGenerate.mockRejectedValue(new Error("Unexpected model continuation"));

    for (const step of steps) doGenerate.mockResolvedValueOnce(step);

    return new MockLanguageModelV3({ doGenerate });
  }

  /** Model that always asks for batch_research, so any re-call would show as an extra step. */
  function alwaysResearchModel() {
    return new MockLanguageModelV3({ doGenerate: async () => researchStep() });
  }

  it("stops after the first failed batch_research step with no re-calls", async () => {
    const model = alwaysResearchModel();

    const failure = new AgentValidationError("DOAD policy read_file correction budget exhausted");

    const research = vi.spyOn(DoadFooAgent.prototype, "research").mockRejectedValue(failure);
    const coordinator = await makeCoordinator(model);

    await expect(coordinator.processWithPrimeFoo("safe context")).rejects.toBe(failure);
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(research).toHaveBeenCalledTimes(1);
    research.mockRestore();
  });

  it("fails loudly if a model keeps requesting tools instead of completing an answer", async () => {
    const model = alwaysResearchModel();
    const research = vi.spyOn(DoadFooAgent.prototype, "research").mockResolvedValue("DOAD answer");
    const coordinator = await makeCoordinator(model);

    await expect(coordinator.processWithPrimeFoo("safe context")).rejects.toThrow(
      AgentValidationError
    );
    expect(model.doGenerateCalls).toHaveLength(4);
    expect(model.doGenerateCalls[3]?.toolChoice).toEqual({ type: "none" });
    expect(research).toHaveBeenCalledTimes(3);
  });

  it("shares the three-call budget between parallel research and feedback tools", async () => {
    const model = new MockLanguageModelV3({
      doGenerate: async () => ({
        ...researchStep(),
        content: [
          ...researchStep().content,
          ...researchStep().content,
          ...researchStep().content.map((call) => ({
            ...call,
            toolName: "generate_feedback_note",
            input: JSON.stringify({ rank: "cpl", context: "Project work" }),
          })),
          ...researchStep().content,
        ],
      }),
    });

    const research = vi.spyOn(DoadFooAgent.prototype, "research").mockResolvedValue("DOAD answer");
    const feedback = vi.spyOn(PaceFooAgent.prototype, "generateNote").mockResolvedValue("Note");
    const coordinator = await makeCoordinator(model);

    await expect(coordinator.processWithPrimeFoo("safe context")).rejects.toThrow(
      "tool call limit exceeded"
    );
    expect(research.mock.calls.length + feedback.mock.calls.length).toBe(3);
    expect(model.doGenerateCalls).toHaveLength(1);
  });

  it("lets the model finish with all three tool results after spending its budget", async () => {
    const model = scriptedModel(
      researchStep(),
      researchStep(),
      researchStep(),
      answerStep("Final answer")
    );

    const research = vi.spyOn(DoadFooAgent.prototype, "research").mockResolvedValue("DOAD answer");
    const coordinator = await makeCoordinator(model);

    await expect(coordinator.processWithPrimeFoo("safe context")).resolves.toMatchObject({
      content: expect.stringContaining("Final answer"),
      shouldRespond: true,
    });
    expect(model.doGenerateCalls[3]?.toolChoice).toEqual({ type: "none" });
    expect(research).toHaveBeenCalledTimes(3);
  });

  it("rejects a batch with a blank question before starting valid sibling work", async () => {
    const model = scriptedModel(researchStep(["Which policy?", " \n "]));

    const research = vi.spyOn(DoadFooAgent.prototype, "research").mockResolvedValue("DOAD answer");
    const coordinator = await makeCoordinator(model);

    await expect(coordinator.processWithPrimeFoo("safe context")).rejects.toThrow(
      AgentValidationError
    );
    expect(research).not.toHaveBeenCalled();
  });

  it("does not confuse a blank stop after research with a deliberate no-reply", async () => {
    const model = scriptedModel(researchStep(), answerStep(""));
    vi.spyOn(DoadFooAgent.prototype, "research").mockResolvedValue("DOAD answer");
    const coordinator = await makeCoordinator(model);

    await expect(coordinator.processWithPrimeFoo("safe context")).rejects.toThrow(
      AgentValidationError
    );
  });

  it("keeps a clean no-text stop with no tools as a deliberate no-reply", async () => {
    const model = scriptedModel(answerStep(""));
    const coordinator = await makeCoordinator(model);

    await expect(coordinator.processWithPrimeFoo("irrelevant email")).resolves.toEqual({
      content: "",
      shouldRespond: false,
    });
  });

  it.each(["length", "content-filter"] as const)(
    "rejects an incomplete result when the SDK reports %s",
    async (reason) => {
      const text = reason === "length" ? "With one important exception:" : "";
      const model = scriptedModel(answerStep(text, reason));
      const coordinator = await makeCoordinator(model);

      await expect(coordinator.processWithPrimeFoo("safe context")).rejects.toThrow(
        AgentValidationError
      );
    }
  );

  it("still continues to the answer step after a successful tool call", async () => {
    let modelCalls = 0;

    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        modelCalls += 1;

        return modelCalls === 1 ? researchStep() : answerStep("Here is the answer.");
      },
    });

    const research = vi.spyOn(DoadFooAgent.prototype, "research").mockResolvedValue("DOAD answer");
    const coordinator = await makeCoordinator(model);

    const response = await coordinator.processWithPrimeFoo("safe context");
    expect(response.shouldRespond).toBe(true);
    expect(response.content).toContain("Here is the answer.");
    expect(model.doGenerateCalls).toHaveLength(2);
    research.mockRestore();
  });
});
