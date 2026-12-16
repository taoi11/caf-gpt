/**
 * tests/unit/BaseAgent.test.ts
 *
 * Unit tests for BaseAgent model routing through the Cloudflare AI binding and its generation wrapper
 *
 * Top-level declarations:
 * - TestBaseAgent: Exposes the text generation wrapper for tests
 * - workersAiAnswer, geminiAnswer, responsesAnswer: Build native provider responses
 * - stubAiBinding: Captures binding calls without sending requests
 * - generate: Calls the real SDK with the configured model and provider options
 * - nativeRequest: Reads the gateway URL, method, credential header names and body
 */

import { APICallError, generateText, RetryError } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { createMockEnv } from "../mocks";

import { BaseAgent, createModel, createProviderOptions } from "../../src/agents/utils/BaseAgent";
import { PromptManager } from "../../src/agents/utils/PromptManager";
import { createConfig } from "../../src/config";
import { AgentAPIError, AgentTimeoutError, AgentValidationError } from "../../src/errors";
import { Logger } from "../../src/Logger";

const NATIVE_GATEWAY_URL = "https://workers-binding.ai/ai-gateway/gateways/caf-gpt";
const GLM_MODEL = "@cf/zai-org/glm-5.3";
const GOOGLE_MODEL = "google/gemini-3-flash-preview";
const OPENAI_MODEL = "openai/gpt-5.6-terra";
const mockGenerateText = vi.fn();
const testModel = new MockLanguageModelV3();

/** Exposes BaseAgent generation wrappers for observable logging assertions. */
class TestBaseAgent extends BaseAgent {
  /** Calls the text-generation wrapper with a supplied model identifier. */
  async callText(model: string): Promise<string> {
    return await this.callLangChain({
      model,
      promptName: "test_prompt",
      variables: { user_input: "question" },
      temperature: 0,
      maxOutputTokens: 10,
    });
  }
}

/** Builds a Workers AI chat-completions answer as the binding's raw response. */
function workersAiAnswer(): Response {
  return Response.json({
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

/** Builds a native Gemini Generate Content answer. */
function geminiAnswer(): Response {
  return Response.json({
    candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  });
}

/** Builds a native OpenAI Responses answer. */
function responsesAnswer(): Response {
  return Response.json({
    id: "resp_1",
    object: "response",
    created_at: 1,
    model: "gpt-5.6-terra",
    status: "completed",
    output: [
      {
        type: "message",
        id: "msg_1",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "ok", annotations: [] }],
      },
    ],
    incomplete_details: null,
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  });
}

/** Replaces the mock AI binding's run path and provider-native fetch with one answer builder. */
function stubAiBinding(env: Env, answer: () => Response) {
  const run = vi.fn().mockImplementation(async () => answer());
  const nativeFetch = vi.fn<typeof fetch>(async () => answer());

  Object.assign(env.AI, { run, fetch: nativeFetch });

  return { run, nativeFetch };
}

/** Generates once through the real model factory and provider options, as the agents do. */
async function generate(env: Env, model: string, abortSignal?: AbortSignal) {
  return await generateText({
    model: createModel(env, model),
    providerOptions: createProviderOptions(model),
    system: "Synthetic system.",
    prompt: "Synthetic prompt.",
    maxOutputTokens: 16384,
    maxRetries: 0,
    abortSignal,
  });
}

/** Reads the first provider-native request: URL, method, credential header names and JSON body. */
function nativeRequest(nativeFetch: Mock<typeof fetch>) {
  const [url, init] = nativeFetch.mock.calls[0] ?? [];
  const headerNames = [...new Headers(init?.headers).keys()];

  return {
    url: String(url),
    method: init?.method,
    credentialHeaders: headerNames.filter((name) => /authorization|api-key/i.test(name)),
    body: JSON.parse(String(init?.body)),
  };
}

describe("BaseAgent provider options", () => {
  it("sets high reasoning and disables response storage for GPT-5.6 Terra and Luna", () => {
    const expected = {
      openai: {
        forceReasoning: true,
        reasoningEffort: "high",
        store: false,
      },
    };

    expect(createProviderOptions("openai/gpt-5.6-terra")).toEqual(expected);
    expect(createProviderOptions("openai/gpt-5.6-luna")).toEqual(expected);
  });

  it("does not share mutable GPT-5.6 provider options across calls", () => {
    const openai = createProviderOptions("openai/gpt-5.6-terra")?.openai;

    if (!openai) throw new Error("Expected OpenAI provider options");

    openai.store = true;
    expect(createProviderOptions("openai/gpt-5.6-luna")?.openai.store).toBe(false);
  });

  it("does not attach GPT-5.6 options to unrelated models", () => {
    expect(createProviderOptions("gpt-5.4")).toBeUndefined();
    expect(createProviderOptions("@cf/moonshotai/kimi-k2.7-code")).toBeUndefined();
  });
});

describe("createModel through the Cloudflare AI binding", () => {
  it.each([GLM_MODEL, "@cf/deepseek-ai/deepseek-v4.1-flash-1017"])(
    "runs %s on the Workers AI run path through caf-gpt with high reasoning",
    async (model) => {
      const env = createMockEnv();
      const { run, nativeFetch } = stubAiBinding(env, workersAiAnswer);
      const result = await generate(env, model);

      expect(result.text).toBe("ok");
      expect(nativeFetch).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledExactlyOnceWith(
        model,
        expect.objectContaining({
          messages: [
            { role: "system", content: "Synthetic system." },
            { role: "user", content: "Synthetic prompt." },
          ],
          max_tokens: 16384,
          reasoning_effort: "high",
        }),
        expect.objectContaining({
          gateway: expect.objectContaining({ id: "caf-gpt" }),
          returnRawResponse: true,
        })
      );
    }
  );

  it("leaves reasoning effort off Workers AI models outside the reasoning allowlist", async () => {
    const env = createMockEnv();
    const { run } = stubAiBinding(env, workersAiAnswer);

    await generate(env, "@cf/moonshotai/kimi-k2.7-code");
    expect(run.mock.lastCall?.[1]).not.toHaveProperty("reasoning_effort");
  });

  it("sends Google models to native Generate Content through caf-gpt with high thinking and no key", async () => {
    const env = createMockEnv();
    const { run, nativeFetch } = stubAiBinding(env, geminiAnswer);
    const result = await generate(env, GOOGLE_MODEL);

    expect(result.text).toBe("ok");
    expect(run).not.toHaveBeenCalled();
    expect(nativeRequest(nativeFetch)).toEqual({
      url: `${NATIVE_GATEWAY_URL}/google-ai-studio/v1beta/models/gemini-3-flash-preview:generateContent`,
      method: "POST",
      credentialHeaders: [],
      body: {
        generationConfig: { maxOutputTokens: 16384, thinkingConfig: { thinkingLevel: "high" } },
        contents: [{ role: "user", parts: [{ text: "Synthetic prompt." }] }],
        systemInstruction: { parts: [{ text: "Synthetic system." }] },
      },
    });
  });

  it("sends OpenAI overrides to native Responses through caf-gpt with high reasoning, no storage and no key", async () => {
    const env = createMockEnv();
    const { run, nativeFetch } = stubAiBinding(env, responsesAnswer);
    const result = await generate(env, OPENAI_MODEL);

    expect(result.text).toBe("ok");
    expect(run).not.toHaveBeenCalled();
    expect(nativeRequest(nativeFetch)).toMatchObject({
      url: `${NATIVE_GATEWAY_URL}/openai/v1/responses`,
      method: "POST",
      credentialHeaders: [],
      body: { model: "gpt-5.6-terra", store: false, reasoning: { effort: "high" } },
    });
  });

  it("returns a vendor HTTP error to the SDK with its status for classification", async () => {
    const env = createMockEnv();

    const { nativeFetch } = stubAiBinding(env, () =>
      Response.json(
        {
          error: { code: 403, message: "Provider rejected request", status: "PERMISSION_DENIED" },
        },
        { status: 403 }
      )
    );

    await expect(generate(env, GOOGLE_MODEL)).rejects.toMatchObject({
      name: "AI_APICallError",
      statusCode: 403,
    });
    expect(nativeFetch).toHaveBeenCalledOnce();
  });

  it("forwards the caller's abort signal and rethrows a binding abort unchanged", async () => {
    const env = createMockEnv();
    const { run } = stubAiBinding(env, workersAiAnswer);
    const controller = new AbortController();

    await generate(env, GLM_MODEL, controller.signal);
    expect(run.mock.lastCall?.[2].signal).toBe(controller.signal);
    const failure = new DOMException("Stopped", "AbortError");
    run.mockRejectedValueOnce(failure);
    await expect(generate(env, GLM_MODEL)).rejects.toBe(failure);
  });
});

describe("BaseAgent text generation", () => {
  beforeEach(() => {
    mockGenerateText.mockReset();
  });

  it("generates GLM text through the real factory and SDK with high reasoning", async () => {
    const env = createMockEnv();
    const { run } = stubAiBinding(env, workersAiAnswer);
    vi.spyOn(PromptManager.prototype, "renderPrompt").mockResolvedValue({
      system: "system",
      user: "question",
    });

    await expect(new TestBaseAgent(env, createConfig(env)).callText(GLM_MODEL)).resolves.toBe("ok");
    expect(run).toHaveBeenCalledExactlyOnceWith(
      GLM_MODEL,
      expect.objectContaining({ temperature: 0, max_tokens: 10, reasoning_effort: "high" }),
      expect.objectContaining({ gateway: expect.objectContaining({ id: "caf-gpt" }) })
    );
  });

  it("logs only numeric API status and binding error codes from real gateway failures", async () => {
    const env = createMockEnv();
    vi.spyOn(PromptManager.prototype, "renderPrompt").mockResolvedValue({
      system: "system",
      user: "q",
    });
    const error = vi.spyOn(Logger.getInstance(), "error");

    const { run, nativeFetch } = stubAiBinding(env, () =>
      Response.json({ error: { code: 403, message: "Private provider text" } }, { status: 403 })
    );

    run.mockRejectedValue(
      Object.assign(new Error("7003: Private provider text"), { name: "InferenceUpstreamError" })
    );
    const agent = new TestBaseAgent(env, createConfig(env));

    await expect(agent.callText(GOOGLE_MODEL)).rejects.toThrow(AgentAPIError);
    expect(error).toHaveBeenLastCalledWith(
      "AI SDK call failed",
      expect.objectContaining({ apiStatus: 403 })
    );
    await expect(agent.callText(GLM_MODEL)).rejects.toThrow(AgentAPIError);
    expect(error).toHaveBeenLastCalledWith(
      "AI SDK call failed",
      expect.objectContaining({ aiUpstreamCode: 7003 })
    );
    expect(nativeFetch).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
    expect(JSON.stringify(error.mock.calls)).not.toContain("Private");
  });

  it("preserves Responses options for text generation", async () => {
    const modelIdentifier = "openai/gpt-5.6-luna";
    vi.spyOn(PromptManager.prototype, "renderPrompt").mockResolvedValue({
      system: "system",
      user: "question",
    });
    mockGenerateText.mockResolvedValueOnce({ text: "answer" });

    const testEnv = createMockEnv();

    const agent = new TestBaseAgent(testEnv, createConfig(testEnv), {
      createModel: vi.fn(() => testModel),
      generateText: mockGenerateText,
    });

    await expect(agent.callText(modelIdentifier)).resolves.toBe("answer");

    expect(mockGenerateText.mock.calls[0]?.[0]).toMatchObject({
      temperature: 0,
      maxOutputTokens: 10,
      providerOptions: createProviderOptions(modelIdentifier),
    });
  });

  it("omits model fields and identifiers from generation log contexts", async () => {
    const modelIdentifier = "openai/private-model-identifier";
    vi.spyOn(PromptManager.prototype, "renderPrompt").mockResolvedValue({
      system: "system",
      user: "question",
    });
    mockGenerateText.mockResolvedValueOnce({ text: "answer" });

    const logger = Logger.getInstance();

    const logSpies = [
      vi.spyOn(logger, "debug"),
      vi.spyOn(logger, "info"),
      vi.spyOn(logger, "warn"),
      vi.spyOn(logger, "error"),
    ];

    const testEnv = createMockEnv();

    const agent = new TestBaseAgent(testEnv, createConfig(testEnv), {
      createModel: vi.fn(() => testModel),
      generateText: mockGenerateText,
    });

    await expect(agent.callText(modelIdentifier)).resolves.toBe("answer");
    mockGenerateText.mockRejectedValueOnce(new Error("provider failed"));
    await expect(agent.callText(modelIdentifier)).rejects.toThrow();

    const calls = logSpies.flatMap((spy) => spy.mock.calls);
    expect(calls.length).toBeGreaterThan(0);

    for (const call of calls) {
      if (call[1]) {
        expect(call[1]).not.toHaveProperty("model");
      }
    }

    expect(JSON.stringify(calls)).not.toContain(modelIdentifier);
  });
  it("keeps empty SDK output a validation error", async () => {
    vi.spyOn(PromptManager.prototype, "renderPrompt").mockResolvedValue({
      system: "system",
      user: "q",
    });
    mockGenerateText.mockResolvedValueOnce({ text: "  " });
    const env = createMockEnv();

    const agent = new TestBaseAgent(env, createConfig(env), {
      createModel: () => testModel,
      generateText: mockGenerateText,
    });

    await expect(agent.callText("gpt-5.4")).rejects.toThrow(AgentValidationError);
    expect(mockGenerateText.mock.lastCall?.[0]).not.toHaveProperty("providerOptions");
  });

  it("rejects nonblank text truncated at the output token limit", async () => {
    mockGenerateText.mockResolvedValueOnce({ text: "With one exception:", finishReason: "length" });
    const env = createMockEnv();
    vi.spyOn(env.ASSETS, "fetch").mockResolvedValueOnce(new Response("Test instructions"));

    const agent = new TestBaseAgent(env, createConfig(env), {
      createModel: () => testModel,
      generateText: mockGenerateText,
    });

    await expect(agent.callText("gpt-5.4")).rejects.toThrow(AgentValidationError);
  });

  it.each(["TimeoutError", "AbortError", "ResponseAborted"])(
    "maps a platform %s from the real SDK to AgentTimeoutError",
    async (name) => {
      const env = createMockEnv();
      vi.spyOn(env.ASSETS, "fetch").mockResolvedValueOnce(new Response("Test instructions"));

      const model = new MockLanguageModelV3({
        doGenerate: vi.fn().mockRejectedValue(new DOMException("Generation stopped", name)),
      });

      const agent = new TestBaseAgent(env, createConfig(env), { createModel: () => model });

      await expect(agent.callText("gpt-5.4")).rejects.toThrow(AgentTimeoutError);
    }
  );

  it("recognizes an upstream timeout status after SDK retries", async () => {
    const timeout = new APICallError({
      message: "Gateway response failed",
      requestBodyValues: {},
      url: "https://gateway.example",
      statusCode: 504,
    });

    mockGenerateText.mockRejectedValueOnce(
      new RetryError({
        message: "Retries exhausted",
        reason: "maxRetriesExceeded",
        errors: [timeout],
      })
    );
    const env = createMockEnv();
    vi.spyOn(env.ASSETS, "fetch").mockResolvedValueOnce(new Response("Test instructions"));

    const agent = new TestBaseAgent(env, createConfig(env), {
      createModel: () => testModel,
      generateText: mockGenerateText,
    });

    await expect(agent.callText("gpt-5.4")).rejects.toThrow(AgentTimeoutError);
  });

  it.each(["", " \n\t "])(
    "rejects and does not cache a 200 prompt with blank body %j",
    async (body) => {
      const env = createMockEnv();

      const fetch = vi
        .spyOn(env.ASSETS, "fetch")
        .mockResolvedValueOnce(new Response(body))
        .mockResolvedValueOnce(new Response("Real instructions"));

      const prompts = new PromptManager(env.ASSETS);

      await expect(prompts.getPrompt("test_prompt")).rejects.toThrow("not found");
      await expect(prompts.getPrompt("test_prompt")).resolves.toBe("Real instructions");
      expect(fetch).toHaveBeenCalledTimes(2);
    }
  );

  it("fails without generation when the prompt asset cannot be loaded", async () => {
    const env = createMockEnv();
    const assetFailure = new Error("Private upstream error");
    vi.spyOn(env.ASSETS, "fetch").mockRejectedValueOnce(assetFailure);
    const warn = vi.spyOn(Logger.getInstance(), "warn");
    const agent = new TestBaseAgent(env, createConfig(env), { generateText: mockGenerateText });

    await expect(agent.callText("gpt-5.4")).rejects.toThrow(
      "Prompt 'test_prompt' not found in static assets"
    );
    expect(mockGenerateText).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("Failed to load prompt from static assets", {
      promptName: "test_prompt",
      errorName: "Error",
    });
  });
});
