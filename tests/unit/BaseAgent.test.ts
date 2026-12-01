/**
 * tests/unit/BaseAgent.test.ts
 *
 * Unit tests for BaseAgent OpenAI Responses and OpenRouter provider routing
 *
 * Tests:
 * - GPT-5.6 reasoning and zero-data-retention provider options
 * - OpenRouter chat routing and reasoning options
 * - Cloudflare AI binding/Gateway transport construction
 * - Text generation call options and safe logging
 */

import { createOpenAI as createRealOpenAI } from "@ai-sdk/openai";
import { createOpenRouter as createRealOpenRouter } from "@openrouter/ai-sdk-provider";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createGatewayFetch as createRealGatewayFetch } from "workers-ai-provider/gateway";
import { createMockEnv } from "../mocks";

import { BaseAgent, createModel, createProviderOptions } from "../../src/agents/utils/BaseAgent";
import { PromptManager } from "../../src/agents/utils/PromptManager";
import { createConfig } from "../../src/config";
import { Logger } from "../../src/Logger";

const mockCreateGatewayFetch = vi.fn<typeof createRealGatewayFetch>();
const mockCreateOpenAI = vi.fn<typeof createRealOpenAI>();
const mockCreateOpenRouter = vi.fn<typeof createRealOpenRouter>();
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
    mockCreateOpenRouter.mockReset();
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
      createOpenRouter: mockCreateOpenRouter,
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

  it("sets high reasoning for OpenRouter models", () => {
    expect(createProviderOptions("openrouter/google/gemini-4-neon")).toEqual({
      openrouter: { reasoning: { effort: "high" } },
    });
  });

  it("builds an OpenRouter chat model through the Worker AI Gateway binding", () => {
    const env = createMockEnv();
    const gatewayFetch = createRealGatewayFetch({ binding: env.AI, gateway: "test" });
    const openrouter = createRealOpenRouter({ apiKey: "unused" });
    const chatModel = openrouter.chat("google/gemini-4-neon");
    const chat = vi.spyOn(openrouter, "chat").mockReturnValue(chatModel);
    mockCreateGatewayFetch.mockReturnValueOnce(gatewayFetch);
    mockCreateOpenRouter.mockReturnValueOnce(openrouter);

    const result = createModel(env, "openrouter/google/gemini-4-neon", {
      createGatewayFetch: mockCreateGatewayFetch,
      createOpenAI: mockCreateOpenAI,
      createOpenRouter: mockCreateOpenRouter,
    });

    expect(result).toBe(chatModel);
    expect(mockCreateGatewayFetch).toHaveBeenCalledWith({
      binding: env.AI,
      gateway: "caf-gpt",
      byok: false,
    });
    expect(mockCreateOpenRouter).toHaveBeenCalledWith({ apiKey: "unused", fetch: gatewayFetch });
    expect(chat).toHaveBeenCalledWith("google/gemini-4-neon");
    expect(mockCreateOpenAI).not.toHaveBeenCalled();
  });

  it("forwards the OPENROUTER_TOKEN secret as a BYOK key when configured", () => {
    const env = Object.assign(createMockEnv(), { OPENROUTER_TOKEN: "test-token" });
    const gatewayFetch = createRealGatewayFetch({ binding: env.AI, gateway: "test" });
    const openrouter = createRealOpenRouter({ apiKey: "unused" });
    vi.spyOn(openrouter, "chat").mockReturnValue(openrouter.chat("google/gemini-4-neon"));
    mockCreateGatewayFetch.mockReturnValueOnce(gatewayFetch);
    mockCreateOpenRouter.mockReturnValueOnce(openrouter);

    createModel(env, "openrouter/google/gemini-4-neon", {
      createGatewayFetch: mockCreateGatewayFetch,
      createOpenAI: mockCreateOpenAI,
      createOpenRouter: mockCreateOpenRouter,
    });

    expect(mockCreateGatewayFetch).toHaveBeenCalledWith({
      binding: env.AI,
      gateway: "caf-gpt",
      byok: true,
    });
    expect(mockCreateOpenRouter).toHaveBeenCalledWith({
      apiKey: "test-token",
      fetch: gatewayFetch,
    });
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
});
