/**
 * src/agents/utils/BaseAgent.ts
 *
 * Base agent with Workers AI, OpenRouter and OpenAI Responses integration through AI Gateway
 *
 * Top-level declarations:
 * - BaseAgentDependencies: Injectable model and generation functions for BaseAgent workflows
 * - CreateModelDependencies: Injectable provider factories for model construction
 * - BaseAgent: Base agent with AI SDK integration and template-based prompts
 * - isOpenAIResponsesModel: Checks if a model uses the OpenAI Responses provider
 * - createModel: Routes Workers AI, OpenRouter or OpenAI Responses models through AI Gateway
 * - createProviderOptions: Creates model-specific provider options
 * - callLangChain: Plain-text model call used by one-call sub-agents
 */

import { createOpenAI } from "@ai-sdk/openai";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { LanguageModel } from "ai";
import { generateText } from "ai";
import { createWorkersAI } from "workers-ai-provider";
import { createGatewayFetch } from "workers-ai-provider/gateway";
import type { AppConfig } from "../../config";
import { AgentAPIError, AgentTimeoutError, AgentValidationError } from "../../errors";
import { getSafeErrorMetadata, Logger } from "../../Logger";
import { DocumentRetriever } from "../../storage/DocumentRetriever";
import { PromptManager } from "./PromptManager";

interface LLMCallParams {
  model: string;
  promptName: string;
  variables: Record<string, string>;
  temperature: number;
  maxOutputTokens: number;
}

type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;

type JsonObject = { [key: string]: JsonValue | undefined };

type ModelProviderOptions = Record<string, JsonObject>;

// Injectable provider factories used to construct an OpenAI Responses model.
export interface CreateModelDependencies {
  createOpenAI: typeof createOpenAI;
  createOpenRouter: typeof createOpenRouter;
  createGatewayFetch: typeof createGatewayFetch;
}

// Injectable AI SDK functions used by BaseAgent and its subclasses.
export interface BaseAgentDependencies {
  createModel: typeof createModel;
  generateText: typeof generateText;
}

const CLOUDFLARE_AI_GATEWAY = "caf-gpt";
const OPENAI_MODEL_PREFIX = "openai/";
const OPENROUTER_MODEL_PREFIX = "openrouter/";
const GPT_56_MODEL_PREFIX = "openai/gpt-5.6-";

const OPENAI_RESPONSES_OPTIONS = {
  openai: {
    forceReasoning: true,
    reasoningEffort: "high",
    store: false,
  },
} as const satisfies ModelProviderOptions;

// Checks whether a model uses the OpenAI Responses provider through AI Gateway.
function isOpenAIResponsesModel(model: string): boolean {
  return model.startsWith(GPT_56_MODEL_PREFIX);
}

/** Creates model-specific reasoning and storage options for AI SDK calls. */
export function createProviderOptions(model: string): ModelProviderOptions | undefined {
  if (model === "@cf/zai-org/glm-5.3") {
    return { "workers-ai": { reasoning_effort: "high" } };
  }

  if (model.startsWith(OPENROUTER_MODEL_PREFIX)) {
    return { openrouter: { reasoning: { effort: "high" } } };
  }

  return isOpenAIResponsesModel(model) ? OPENAI_RESPONSES_OPTIONS : undefined;
}

/**
 * Routes models through AI Gateway: `@cf/` via the Workers AI binding, `openrouter/<id>` via
 * OpenRouter chat with the gateway's stored OpenRouter key, anything else via OpenAI Responses.
 */
export function createModel(
  env: Env,
  model: string,
  dependencies: CreateModelDependencies = { createOpenAI, createOpenRouter, createGatewayFetch }
): LanguageModel {
  if (model.startsWith("@cf/")) {
    return createWorkersAI({
      binding: env.AI,
      gateway: { id: CLOUDFLARE_AI_GATEWAY },
    })(model);
  }

  if (model.startsWith(OPENROUTER_MODEL_PREFIX)) {
    // Forward the Worker's OPENROUTER_TOKEN secret (BYOK); without it, AI Gateway uses its stored key.
    const token = env.OPENROUTER_TOKEN;

    const openrouter = dependencies.createOpenRouter({
      apiKey: token ?? "unused",
      fetch: dependencies.createGatewayFetch({
        binding: env.AI,
        gateway: CLOUDFLARE_AI_GATEWAY,
        byok: Boolean(token),
      }),
    });

    return openrouter.chat(model.slice(OPENROUTER_MODEL_PREFIX.length));
  }

  const openai = dependencies.createOpenAI({
    apiKey: "unused",
    fetch: dependencies.createGatewayFetch({
      binding: env.AI,
      gateway: CLOUDFLARE_AI_GATEWAY,
    }),
  });

  const modelId = model.startsWith(OPENAI_MODEL_PREFIX)
    ? model.slice(OPENAI_MODEL_PREFIX.length)
    : model;

  return openai.responses(modelId);
}

export abstract class BaseAgent {
  protected logger: Logger;
  protected config: AppConfig;
  protected promptManager: PromptManager;
  protected docRetriever: DocumentRetriever;
  protected dependencies: BaseAgentDependencies;
  private modelCache: Map<string, LanguageModel> = new Map();

  constructor(
    protected env: Env,
    config: AppConfig,
    dependencies: Partial<BaseAgentDependencies> = {}
  ) {
    this.config = config;
    this.logger = Logger.getInstance();
    this.promptManager = new PromptManager(env.ASSETS);
    this.docRetriever = new DocumentRetriever(env.R2_BUCKET);
    this.dependencies = {
      createModel,
      generateText,
      ...dependencies,
    };
  }

  protected getCachedModel(model: string): LanguageModel {
    let cached = this.modelCache.get(model);

    if (!cached) {
      cached = this.dependencies.createModel(this.env, model);
      this.modelCache.set(model, cached);
      this.logger.debug("Created and cached new AI SDK model");
    }

    return cached;
  }

  // Plain-text model call used by one-call sub-agents
  protected async callLangChain(params: LLMCallParams): Promise<string> {
    try {
      this.logger.info("Calling AI SDK via Cloudflare AI Gateway", {
        promptName: params.promptName,
      });

      const rendered = await this.promptManager.renderPrompt(params.promptName, params.variables);
      const model = this.getCachedModel(params.model);
      const providerOptions = createProviderOptions(params.model);

      const generationOptions = {
        model,
        system: rendered.system,
        prompt: rendered.user,
        temperature: params.temperature,
        maxOutputTokens: params.maxOutputTokens,
      };

      if (providerOptions) {
        Object.assign(generationOptions, { providerOptions });
      }

      const result = await this.dependencies.generateText(generationOptions);

      if (!result.text || result.text.trim().length === 0) {
        throw new AgentValidationError("AI SDK returned empty content");
      }

      this.logger.info("AI SDK call successful");

      return result.text;
    } catch (error) {
      this.logger.error("AI SDK call failed", {
        promptName: params.promptName,
        ...getSafeErrorMetadata(error),
      });

      if (error instanceof AgentValidationError) throw error;

      const errorMessage = error instanceof Error ? error.message : String(error);

      if (errorMessage.includes("timeout") || errorMessage.includes("timed out")) {
        throw new AgentTimeoutError(`AI SDK call timed out: ${errorMessage}`);
      }

      throw new AgentAPIError(`AI SDK call failed: ${errorMessage}`);
    }
  }
}
