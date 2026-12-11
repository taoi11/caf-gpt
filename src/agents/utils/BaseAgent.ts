/**
 * src/agents/utils/BaseAgent.ts
 *
 * Base agent with Workers AI, Google Gemini and OpenAI Responses integration through AI Gateway
 *
 * Top-level declarations:
 * - BaseAgentDependencies: Injectable model and generation functions for BaseAgent workflows
 * - CreateModelDependencies: Injectable provider factories for model construction
 * - BaseAgent: Base agent with AI SDK integration and template-based prompts
 * - createModel: Routes Workers AI, Google Gemini or OpenAI Responses models through AI Gateway
 * - createProviderOptions: Creates model-specific provider options
 * - createNeonCatalogFetch: Sends native Neon JSON to the keyless catalog binding
 * - stopOnToolError: Stops a generation loop after a tool failure
 * - getProviderError: Gets the last provider failure when AI SDK retries wrap it
 * - isModelTimeout: Detects AI SDK and platform abort or timeout errors
 */

import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import {
  APICallError,
  generateText,
  type LanguageModel,
  RetryError,
  type StepResult,
  type ToolSet,
} from "ai";
import { createWorkersAI } from "workers-ai-provider";
import { createGatewayFetch } from "workers-ai-provider/gateway";
import { z } from "zod";
import type { AppConfig } from "../../config";
import { AgentAPIError, AgentTimeoutError, AgentValidationError } from "../../errors";
import { getSafeErrorMetadata, Logger } from "../../Logger";
import { getAiUpstreamCode } from "../../email/utils/LogRedaction";
import { DocumentRetriever } from "../../storage/DocumentRetriever";
import { PromptManager } from "./PromptManager";

interface LLMCallParams {
  model: string;
  promptName: string;
  variables: Record<string, string>;
  temperature: number;
  maxOutputTokens: number;
}

type ModelProviderOptions = NonNullable<Parameters<typeof generateText>[0]["providerOptions"]>;

// Injectable provider factories used to construct gateway-routed models.
export interface CreateModelDependencies {
  createOpenAI: typeof createOpenAI;
  createGoogleGenerativeAI: typeof createGoogleGenerativeAI;
  createGatewayFetch: typeof createGatewayFetch;
}

// Injectable AI SDK functions used by BaseAgent and its subclasses.
export interface BaseAgentDependencies {
  createModel: typeof createModel;
  generateText: typeof generateText;
}

const CLOUDFLARE_AI_GATEWAY = "caf-gpt";
const OPENAI_MODEL_PREFIX = "openai/";
const GOOGLE_MODEL_PREFIX = "google/";
const GPT_56_MODEL_PREFIX = "openai/gpt-5.6-";
const NEON_CATALOG_MODEL = "google/gemini-4-neon";
const NativeJsonSchema = z.record(z.string(), z.json());

// Workers AI models that accept `reasoning_effort: "high"`; other `@cf/` models may reject it.
const WORKERS_AI_REASONING_MODELS = new Set([
  "@cf/zai-org/glm-5.3",
  "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
]);

/** Creates model-specific reasoning and storage options for AI SDK calls. */
export function createProviderOptions(model: string): ModelProviderOptions | undefined {
  if (WORKERS_AI_REASONING_MODELS.has(model)) {
    return { "workers-ai": { reasoning_effort: "high" } };
  }

  if (model.startsWith(GOOGLE_MODEL_PREFIX)) {
    return { google: { thinkingConfig: { thinkingLevel: "high" } } };
  }

  return model.startsWith(GPT_56_MODEL_PREFIX)
    ? { openai: { forceReasoning: true, reasoningEffort: "high", store: false } }
    : undefined;
}

/**
 * Sends only Neon's nonstreaming native Generate Content JSON through catalog AI.run.
 * The catalog selects Vertex with Cloudflare-managed credentials; SDK headers never leave here.
 * @param env Worker bindings; returnRawResponse keeps the native Google response parser in charge.
 */
export function createNeonCatalogFetch(env: Env): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const bodyText = z.string().safeParse(init?.body);

    if (
      url.origin !== "https://generativelanguage.googleapis.com" ||
      url.pathname !== "/v1beta/models/gemini-4-neon:generateContent" ||
      url.search !== "" ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== "" ||
      init?.method !== "POST" ||
      !bodyText.success
    ) {
      throw new AgentValidationError("Unsupported Neon transport request");
    }

    const body = NativeJsonSchema.parse(JSON.parse(bodyText.data));

    const response = await env.AI.run(NEON_CATALOG_MODEL, body, {
      gateway: { id: CLOUDFLARE_AI_GATEWAY },
      extraHeaders: { "cf-aig-allowed-providers": "google-vertex-ai" },
      returnRawResponse: true,
      signal: init.signal ?? undefined,
    });

    // The generated unknown-model overload omits the returnRawResponse specialization.
    if (!(response instanceof Response)) {
      throw new AgentValidationError("Neon binding did not return a raw response");
    }

    return response;
  };
}

/**
 * Routes Workers AI through its binding, Neon through the native catalog transport, other
 * Google models through passthrough, and remaining models through OpenAI Responses.
 * Third-party requests carry no provider key and use Unified Billing or a stored gateway key.
 */
export function createModel(
  env: Env,
  model: string,
  dependencies: CreateModelDependencies = {
    createOpenAI,
    createGoogleGenerativeAI,
    createGatewayFetch,
  }
): LanguageModel {
  if (model.startsWith("@cf/")) {
    return createWorkersAI({
      binding: env.AI,
      gateway: { id: CLOUDFLARE_AI_GATEWAY },
    })(model);
  }

  if (model === NEON_CATALOG_MODEL) {
    return dependencies.createGoogleGenerativeAI({
      apiKey: "unused",
      fetch: createNeonCatalogFetch(env),
    })("gemini-4-neon");
  }

  const gatewayFetch = dependencies.createGatewayFetch({
    binding: env.AI,
    gateway: CLOUDFLARE_AI_GATEWAY,
  });

  if (model.startsWith(GOOGLE_MODEL_PREFIX)) {
    return dependencies.createGoogleGenerativeAI({ apiKey: "unused", fetch: gatewayFetch })(
      model.slice(GOOGLE_MODEL_PREFIX.length)
    );
  }

  const openai = dependencies.createOpenAI({ apiKey: "unused", fetch: gatewayFetch });

  const modelId = model.startsWith(OPENAI_MODEL_PREFIX)
    ? model.slice(OPENAI_MODEL_PREFIX.length)
    : model;

  return openai.responses(modelId);
}

/** Stops after the first failed tool step so the model cannot retry the failed call. */
export function stopOnToolError<Tools extends ToolSet>({
  steps,
}: {
  steps: Array<StepResult<Tools>>;
}): boolean {
  return steps.at(-1)?.content.some((part) => part.type === "tool-error") ?? false;
}

/** Gets the underlying provider failure after the AI SDK's retry handling. */
export function getProviderError<Thrown>(error: Thrown): Error | DOMException | undefined {
  const failure = RetryError.isInstance(error) ? error.lastError : error;

  if (
    APICallError.isInstance(failure) ||
    failure instanceof Error ||
    failure instanceof DOMException
  ) {
    return failure;
  }
}

/** Recognizes SDK/platform cancellation names and upstream HTTP timeout statuses. */
export function isModelTimeout<Thrown>(error: Thrown): boolean {
  const failure = getProviderError(error);
  const apiError = APICallError.isInstance(failure) ? failure : undefined;

  if (apiError?.statusCode === 408 || apiError?.statusCode === 504) return true;

  return [failure, apiError?.cause].some(
    (candidate) =>
      (candidate instanceof Error || candidate instanceof DOMException) &&
      (candidate.name === "TimeoutError" ||
        candidate.name === "AbortError" ||
        candidate.name === "ResponseAborted")
  );
}

/** Shares model, prompt and document access among the agents. */
export abstract class BaseAgent {
  protected logger = Logger.getInstance();
  protected promptManager: PromptManager;
  protected docRetriever: DocumentRetriever;
  protected dependencies: BaseAgentDependencies;
  private modelCache: Map<string, LanguageModel> = new Map();

  constructor(
    protected env: Env,
    protected config: AppConfig,
    dependencies: Partial<BaseAgentDependencies> = {}
  ) {
    this.promptManager = new PromptManager(env.ASSETS);
    this.docRetriever = new DocumentRetriever(env.R2_BUCKET);
    this.dependencies = { createModel, generateText, ...dependencies };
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
        ...(providerOptions && { providerOptions }),
      };

      const result = await this.dependencies.generateText(generationOptions);

      if (result.finishReason === "length") {
        throw new AgentValidationError("AI SDK truncated the answer at the output token limit");
      }

      if (!result.text || result.text.trim().length === 0) {
        throw new AgentValidationError("AI SDK returned empty content");
      }

      this.logger.info("AI SDK call successful");

      return result.text;
    } catch (error) {
      const failure = getProviderError(error);
      const apiStatus = APICallError.isInstance(failure) ? failure.statusCode : undefined;
      const aiUpstreamCode = getAiUpstreamCode(failure);

      this.logger.error("AI SDK call failed", {
        promptName: params.promptName,
        ...getSafeErrorMetadata(error),
        apiStatus,
        aiUpstreamCode,
      });

      if (error instanceof AgentValidationError) throw error;

      const errorMessage = error instanceof Error ? error.message : String(error);

      if (isModelTimeout(error) || /timeout|timed out/i.test(errorMessage)) {
        throw new AgentTimeoutError("AI SDK call timed out or was aborted");
      }

      throw new AgentAPIError(`AI SDK call failed: ${errorMessage}`);
    }
  }
}
