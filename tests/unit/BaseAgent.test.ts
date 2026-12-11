/**
 * tests/unit/BaseAgent.test.ts
 *
 * Unit tests for BaseAgent OpenAI Responses and Google Gemini provider routing
 *
 * Tests:
 * - GPT-5.6 reasoning and zero-data-retention provider options
 * - Google Gemini routing and thinking options
 * - Cloudflare AI binding/Gateway transport construction
 * - Text generation call options and safe logging
 */

import { createGoogleGenerativeAI as createRealGoogle } from "@ai-sdk/google";
import { createOpenAI as createRealOpenAI } from "@ai-sdk/openai";
import { APICallError, generateText, RetryError } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createGatewayFetch as createRealGatewayFetch } from "workers-ai-provider/gateway";
import { createMockEnv } from "../mocks";

import {
  BaseAgent,
  createModel,
  createProviderOptions,
  createNeonCatalogFetch,
} from "../../src/agents/utils/BaseAgent";
import { PromptManager } from "../../src/agents/utils/PromptManager";
import { createConfig } from "../../src/config";
import { AgentTimeoutError, AgentValidationError } from "../../src/errors";
import { Logger } from "../../src/Logger";

const mockCreateGatewayFetch = vi.fn<typeof createRealGatewayFetch>();
const mockCreateOpenAI = vi.fn<typeof createRealOpenAI>();
const mockCreateGoogle = vi.fn<typeof createRealGoogle>();
const mockGenerateText = vi.fn();
const testModel = createRealOpenAI({ apiKey: "unused" }).responses("test");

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

describe("BaseAgent OpenAI Responses routing", () => {
  beforeEach(() => {
    mockCreateGatewayFetch.mockReset().mockReturnValue(vi.fn());
    mockCreateOpenAI.mockReset();
    mockCreateGoogle.mockReset();
    mockGenerateText.mockReset();
  });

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

  it("builds an OpenAI Responses model through the Worker AI Gateway binding", () => {
    const env = createMockEnv();
    const gatewayFetch = createRealGatewayFetch({ binding: env.AI, gateway: "test" });
    const responsesModel = createRealOpenAI({ apiKey: "unused" }).responses("gpt-5.6-terra");
    const openai = createRealOpenAI({ apiKey: "unused" });
    const responses = vi.spyOn(openai, "responses").mockReturnValue(responsesModel);
    mockCreateGatewayFetch.mockReturnValueOnce(gatewayFetch);
    mockCreateOpenAI.mockReturnValueOnce(openai);

    const result = createModel(env, "openai/gpt-5.6-terra", {
      createGatewayFetch: mockCreateGatewayFetch,
      createOpenAI: mockCreateOpenAI,
      createGoogleGenerativeAI: mockCreateGoogle,
    });

    expect(result).toBe(responsesModel);
    expect(mockCreateGatewayFetch).toHaveBeenCalledWith({
      binding: env.AI,
      gateway: "caf-gpt",
    });
    expect(mockCreateOpenAI).toHaveBeenCalledWith({
      apiKey: "unused",
      fetch: gatewayFetch,
    });
    expect(responses).toHaveBeenCalledWith("gpt-5.6-terra");
  });

  it("sets high thinking for Google models", () => {
    expect(createProviderOptions("google/gemini-4-neon")).toEqual({
      google: { thinkingConfig: { thinkingLevel: "high" } },
    });
  });

  it("builds a native Gemini model through the Worker AI Gateway binding without a key", () => {
    const env = createMockEnv();
    mockCreateGoogle.mockImplementationOnce(createRealGoogle);

    const result = createModel(env, "google/gemini-4-neon", {
      createGatewayFetch: mockCreateGatewayFetch,
      createOpenAI: mockCreateOpenAI,
      createGoogleGenerativeAI: mockCreateGoogle,
    });

    expect(result).toMatchObject({ modelId: "gemini-4-neon", provider: "google.generative-ai" });
    expect(mockCreateGatewayFetch).not.toHaveBeenCalled();
    expect(mockCreateGoogle).toHaveBeenCalledWith({
      apiKey: "unused",
      fetch: expect.any(Function),
    });
    expect(mockCreateOpenAI).not.toHaveBeenCalled();
  });

  it("sends Neon native JSON through the catalog binding with Vertex and no credentials", async () => {
    const env = createMockEnv();

    const run = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            candidates: [
              { content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" },
            ],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
          }),
          { headers: { "content-type": "application/json" } }
        )
    );

    const gateway = vi.fn();

    Object.assign(env.AI, { run, gateway });

    const result = await generateText({
      model: createModel(env, "google/gemini-4-neon"),
      providerOptions: createProviderOptions("google/gemini-4-neon"),
      system: "Synthetic diagnostic.",
      prompt: "Say ok.",
      temperature: 1,
      maxOutputTokens: 16384,
      maxRetries: 0,
    });

    expect(result.text).toBe("ok");
    expect(gateway).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledExactlyOnceWith(
      "google/gemini-4-neon",
      {
        generationConfig: {
          maxOutputTokens: 16384,
          temperature: 1,
          thinkingConfig: { thinkingLevel: "high" },
        },
        contents: [{ role: "user", parts: [{ text: "Say ok." }] }],
        systemInstruction: { parts: [{ text: "Synthetic diagnostic." }] },
      },
      {
        gateway: { id: "caf-gpt" },
        extraHeaders: { "cf-aig-allowed-providers": "google-vertex-ai" },
        returnRawResponse: true,
        signal: undefined,
      }
    );
  });

  it("preserves the native raw response, abort signal, and binding failures", async () => {
    const env = createMockEnv();

    const response = Response.json(
      { error: { code: 403, message: "Private provider text" } },
      { status: 403 }
    );

    const run = vi.fn().mockResolvedValue(response);
    Object.assign(env.AI, { run });
    const fetch = createNeonCatalogFetch(env);
    const signal = new AbortController().signal;
    const init = { method: "POST", body: JSON.stringify({ contents: [] }), signal };

    const url =
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent";

    await expect(fetch(url, init)).resolves.toBe(response);
    expect(run.mock.lastCall?.[2].signal).toBe(signal);
    const failure = new DOMException("Stopped", "AbortError");
    run.mockRejectedValueOnce(failure);
    await expect(fetch(url, init)).rejects.toBe(failure);
    run.mockResolvedValueOnce({ candidates: [] });
    await expect(fetch(url, init)).rejects.toThrow(AgentValidationError);
  });

  it("lets the Google SDK classify a catalog HTTP error without hiding its status", async () => {
    const env = createMockEnv();

    const run = vi.fn().mockResolvedValue(
      Response.json(
        {
          error: { code: 403, message: "Provider rejected request", status: "PERMISSION_DENIED" },
        },
        { status: 403 }
      )
    );

    Object.assign(env.AI, { run });
    await expect(
      generateText({
        model: createModel(env, "google/gemini-4-neon"),
        prompt: "Synthetic probe",
        maxRetries: 0,
      })
    ).rejects.toMatchObject({ name: "AI_APICallError", statusCode: 403 });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["https://example.com/v1beta/models/gemini-4-neon:generateContent", "POST", "{}"],
    [
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
      "POST",
      "{}",
    ],
    [
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent?key=unused",
      "POST",
      "{}",
    ],
    [
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent",
      "GET",
      "{}",
    ],
    [
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:generateContent",
      "POST",
      "[]",
    ],
  ])("rejects an unsupported Neon request before dispatch: %s %s", async (url, method, body) => {
    const env = createMockEnv();
    const run = vi.fn();
    Object.assign(env.AI, { run });
    await expect(createNeonCatalogFetch(env)(url, { method, body })).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });

  it("leaves other Google models on their existing native passthrough", () => {
    const env = createMockEnv();
    mockCreateGoogle.mockImplementationOnce(createRealGoogle);
    createModel(env, "google/gemini-2.5-flash", {
      createGatewayFetch: mockCreateGatewayFetch,
      createOpenAI: mockCreateOpenAI,
      createGoogleGenerativeAI: mockCreateGoogle,
    });
    expect(mockCreateGatewayFetch).toHaveBeenCalledWith({ binding: env.AI, gateway: "caf-gpt" });
    expect(mockCreateGoogle).toHaveBeenCalledWith({
      apiKey: "unused",
      fetch: mockCreateGatewayFetch.mock.results[0].value,
    });
  });

  it("logs only numeric API status and binding error codes without provider content", async () => {
    const env = createMockEnv();
    vi.spyOn(PromptManager.prototype, "renderPrompt").mockResolvedValue({
      system: "system",
      user: "q",
    });
    const error = vi.spyOn(Logger.getInstance(), "error");

    const failure = new APICallError({
      message: "Private provider text",
      url: "https://private.invalid",
      requestBodyValues: { prompt: "Private prompt" },
      statusCode: 403,
      responseBody: "Private response",
    });

    mockGenerateText.mockRejectedValueOnce(failure);

    const agent = new TestBaseAgent(env, createConfig(env), {
      createModel: () => testModel,
      generateText: mockGenerateText,
    });

    await expect(agent.callText("google/gemini-4-neon")).rejects.toThrow();
    expect(error).toHaveBeenCalledWith(
      "AI SDK call failed",
      expect.objectContaining({ apiStatus: 403 })
    );
    mockGenerateText.mockRejectedValueOnce(
      Object.assign(new Error("7003: Private provider text"), { name: "InferenceUpstreamError" })
    );
    await expect(agent.callText("google/gemini-4-neon")).rejects.toThrow();
    expect(error).toHaveBeenCalledWith(
      "AI SDK call failed",
      expect.objectContaining({ aiUpstreamCode: 7003 })
    );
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

  it.each([
    "TimeoutError",
    "AbortError",
    "ResponseAborted",
  ])("maps a platform %s from the real SDK to AgentTimeoutError", async (name) => {
    const env = createMockEnv();
    vi.spyOn(env.ASSETS, "fetch").mockResolvedValueOnce(new Response("Test instructions"));

    const model = new MockLanguageModelV3({
      doGenerate: vi.fn().mockRejectedValue(new DOMException("Generation stopped", name)),
    });

    const agent = new TestBaseAgent(env, createConfig(env), { createModel: () => model });

    await expect(agent.callText("gpt-5.4")).rejects.toThrow(AgentTimeoutError);
  });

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

  it.each([
    "",
    " \n\t ",
  ])("rejects and does not cache a 200 prompt with blank body %j", async (body) => {
    const env = createMockEnv();

    const fetch = vi
      .spyOn(env.ASSETS, "fetch")
      .mockResolvedValueOnce(new Response(body))
      .mockResolvedValueOnce(new Response("Real instructions"));

    const prompts = new PromptManager(env.ASSETS);

    await expect(prompts.getPrompt("test_prompt")).rejects.toThrow("not found");
    await expect(prompts.getPrompt("test_prompt")).resolves.toBe("Real instructions");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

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
