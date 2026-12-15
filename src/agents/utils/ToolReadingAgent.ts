/**
 * src/agents/utils/ToolReadingAgent.ts
 *
 * Base class for indexed agents that read documents and submit a source-checked answer
 *
 * Top-level declarations:
 * - ToolReadLimits: Read limits and the shared tool correction budget
 * - ToolReadingAgentConfig: Configuration for tool-reading agent behavior (includes tag callback)
 * - ToolReadingAgentDependencies: Injectable BaseAgent dependencies
 * - ToolReadingAgent: Config-driven agent that runs a bounded read and answer submission loop
 */

import { APICallError, stepCountIs, tool, ToolChoiceViolationError } from "ai";
import { z } from "zod";
import type { AppConfig } from "../../config";
import {
  AgentTimeoutError,
  AgentValidationError,
  BaseAppError,
  StorageValidationError,
} from "../../errors";
import {
  getAiUpstreamCode,
  type ToolReadDiagnostics,
  type ToolReadReason,
  toLoggableToolReadDiagnostics,
} from "../../email/utils/LogRedaction";
import { getSafeErrorMetadata } from "../../Logger";
import type { ResearchRequest } from "../../types";
import {
  BaseAgent,
  type BaseAgentDependencies,
  createProviderOptions,
  getProviderError,
  isModelTimeout,
  stopOnToolError as stopOnReadToolError,
} from "./BaseAgent";
import { parseManifestIndex } from "./ManifestParser";

/** Limits for read_file attempts, successful reads, and correctable calls to either tool. */
export interface ToolReadLimits {
  /** Most read_file calls the model may make (good and bad). */
  totalCalls: number;
  /** Most documents the model may successfully read. */
  successfulReads: number;
  /** Bad calls across read_file and submit_answer before the run fails. */
  badCalls: number;
}

/** Configuration for one-call tool-reading agent behavior. */
export interface ToolReadingAgentConfig {
  /** R2 storage category (e.g., "doad", "qro") */
  category: string;
  /** Human-readable policy type for error messages (e.g., "DOAD policy", "QR&O policy") */
  policyType: string;
  /** Model config key in AppConfig.llm.models */
  modelKey: keyof AppConfig["llm"]["models"];
  /** Prompt name for the tool-reading agent */
  promptName: string;
  /** Prompt variable name that receives the full domain index table */
  indexVariableName: string;
  /** Limits enforced by read_file */
  readLimits: ToolReadLimits;
  /** Index filename under the category prefix (default index_v2.md) */
  indexFile?: string;
  /** Domain-specific XML tag formatter for a read Id and its document body */
  formatDocumentTag: (id: string, content: string) => string;
}

/** Injectable dependencies for ToolReadingAgent. */
export type ToolReadingAgentDependencies = Partial<BaseAgentDependencies>;

/** What read_file returns to the model: a document, or a correctable error. */
interface ReadFileResult {
  ok: boolean;
  content: string;
}

export const POLICY_READ_LIMITS = { totalCalls: 5, successfulReads: 3, badCalls: 2 } as const;

/** Config-driven indexed document agent with bounded reads and a final answer tool. */
export class ToolReadingAgent extends BaseAgent {
  constructor(
    env: Env,
    config: AppConfig,
    protected agentConfig: ToolReadingAgentConfig,
    dependencies: ToolReadingAgentDependencies = {}
  ) {
    super(env, config, dependencies);
  }

  async research(request: ResearchRequest): Promise<string> {
    const startTime = Date.now();
    // Counts and a fixed reason code only (never the question, Ids, titles, bodies, or model output).
    const diagnostics: ToolReadDiagnostics = {};

    try {
      this.logger.info(`Starting ${this.agentConfig.category}_foo tool-reading research`);

      if (!request.question || request.question.trim().length === 0) {
        diagnostics.readReason = "empty_question";

        throw new AgentValidationError("Empty research question provided");
      }

      // DocumentRetriever throws typed StorageNotFoundError for a missing or empty index.
      const indexContent = await this.getIndexContent();
      const index = parseManifestIndex(indexContent);
      diagnostics.indexRows = index.rows.length;
      diagnostics.skippedRows = index.skippedRows;

      if (index.rows.length === 0) {
        diagnostics.readReason = "index_no_rows";

        throw new StorageValidationError(
          `${this.agentConfig.policyType} index did not contain readable files`
        );
      }

      const fileById = new Map(index.rows.map((row) => [row.id, row.file]));

      const response = await this.runToolReadingCall(
        request.question,
        indexContent,
        fileById,
        diagnostics
      );

      diagnostics.readReason = "read_ok";

      this.logger.performance(`${this.agentConfig.category}_foo tool-reading research`, startTime, {
        questionLength: request.question.length,
        ...toLoggableToolReadDiagnostics(diagnostics),
      });

      return response;
    } catch (error) {
      const failureMetadata = {
        processingTime: Date.now() - startTime,
        questionLength: request.question?.length ?? 0,
        ...toLoggableToolReadDiagnostics(diagnostics),
        ...getSafeErrorMetadata(error),
      };

      const providerError = getProviderError(error);

      const aiUpstreamCode = getAiUpstreamCode(
        APICallError.isInstance(providerError) ? providerError.cause : providerError
      );

      if (aiUpstreamCode !== undefined) {
        Object.assign(failureMetadata, { aiUpstreamCode });
      }

      this.logger.error(
        `${this.agentConfig.category}_foo tool-reading research failed`,
        failureMetadata
      );

      if (isModelTimeout(error)) {
        throw new AgentTimeoutError(
          `${this.agentConfig.policyType} AI call timed out or was aborted`
        );
      }

      throw error;
    }
  }

  /** Loads the category index table that the model picks documents from. */
  protected async getIndexContent(): Promise<string> {
    return this.docRetriever.getDocument(
      this.agentConfig.category,
      this.agentConfig.indexFile ?? "index_v2.md"
    );
  }

  /** Answers from allowlisted reads or throws a typed error with a fixed diagnostic reason. */
  private async runToolReadingCall(
    question: string,
    indexContent: string,
    fileById: Map<string, string>,
    diagnostics: ToolReadDiagnostics
  ): Promise<string> {
    const { readLimits, policyType } = this.agentConfig;
    const modelConfig = this.config.llm.models[this.agentConfig.modelKey];

    const rendered = await this.promptManager.renderPrompt(this.agentConfig.promptName, {
      [this.agentConfig.indexVariableName]: indexContent,
      user_input: question,
    });

    const providerOptions = createProviderOptions(modelConfig.model);
    // At most three successful reads and two corrections, then the final submission.
    const maxSteps = readLimits.successfulReads + readLimits.badCalls + 1;

    const counts = { totalCalls: 0, successfulReads: 0, badCalls: 0 };
    const readIds = new Set<string>();
    let acceptedAnswer: string | undefined;
    let reservedReads = 0;
    // Rethrow the first execution error after generation so its type survives.
    let toolFailed = false;
    let toolFailure: unknown;
    let toolFailureReason: ToolReadReason = "tool_failed";

    const fail = (reason: ToolReadReason, message: string): AgentValidationError => {
      diagnostics.readReason = reason;

      return new AgentValidationError(message);
    };

    // A bad call is returned to the model to correct; past the budget the run fails loudly.
    // The model-supplied file value is only echoed back to the model, never logged or thrown.
    const markBadCall = (content: string) => {
      if (counts.badCalls >= readLimits.badCalls) {
        toolFailureReason = "bad_call_budget_exhausted";

        throw new AgentValidationError(`${policyType} tool correction budget exhausted`);
      }

      counts.badCalls += 1;

      return { ok: false as const, content };
    };

    const trackToolFailure = async <Result>(execute: () => Result | Promise<Result>) => {
      try {
        return await execute();
      } catch (error) {
        if (!toolFailed) {
          toolFailed = true;
          toolFailure = error;
          diagnostics.readReason = toolFailureReason;
          Object.assign(diagnostics, counts);
        }

        throw error;
      }
    };

    const readFile = async (file: string): Promise<ReadFileResult> => {
      if (counts.totalCalls >= readLimits.totalCalls) {
        toolFailureReason = "call_limit_exceeded";

        throw new AgentValidationError(`${policyType} read_file total call limit exceeded`);
      }

      counts.totalCalls += 1;

      if (counts.successfulReads + reservedReads >= readLimits.successfulReads) {
        return markBadCall("read_file error: successful read limit already reached.");
      }

      const filePath = fileById.get(file);

      if (filePath === undefined) {
        return markBadCall(
          `read_file error: "${file}" is not in the provided index. Choose a valid file from the provided index.`
        );
      }

      // Reserve before awaiting R2 so parallel calls cannot overrun the success cap.
      reservedReads += 1;

      try {
        const doc = await this.docRetriever.getDocument(this.agentConfig.category, filePath);
        const content = this.agentConfig.formatDocumentTag(file, doc);
        readIds.add(file);
        counts.successfulReads += 1;
        const { successfulReads, totalCalls } = counts;
        this.logger.info(
          `${policyType} document read through tool`,
          toLoggableToolReadDiagnostics({ successfulReads, totalCalls })
        );

        return { ok: true, content };
      } finally {
        reservedReads -= 1;
      }
    };

    const generationOptions = {
      model: this.getCachedModel(modelConfig.model),
      system: rendered.system,
      prompt: rendered.user,
      temperature: modelConfig.temperature,
      maxOutputTokens: modelConfig.maxOutputTokens,
      // AI SDK forced tool calling: every step calls a tool, so the answer can only arrive via submit_answer.
      toolChoice: "required" as const,
      onStepStart: () => {
        diagnostics.steps = (diagnostics.steps ?? 0) + 1;
      },
      // A rejected submit_answer call must not end the loop; only an accepted one does.
      stopWhen: [stepCountIs(maxSteps), stopOnReadToolError, () => acceptedAnswer !== undefined],
      tools: {
        read_file: tool({
          description:
            "Read one document from the provided domain index. The file must exactly match an indexed identifier.",
          inputSchema: z.object({
            file: z.string().min(1).describe("Exact indexed document identifier to read"),
          }),
          execute: ({ file }) => trackToolFailure(() => readFile(file)),
        }),
        submit_answer: tool({
          description:
            "Submit the final answer and exact index IDs you successfully read and used.",
          inputSchema: z.object({
            answer: z.string().describe("Final answer with human-readable policy citations"),
            sources: z.array(z.string()).describe("One or more exact IDs from successful reads"),
          }),
          execute: ({ answer, sources }) =>
            trackToolFailure(() => {
              if (answer.trim().length === 0) {
                return markBadCall("submit_answer error: provide a non-blank answer.");
              }

              if (sources.length === 0 || sources.some((id) => !readIds.has(id))) {
                return markBadCall(
                  "submit_answer error: cite at least one source and use only exact index IDs from successful read_file calls in this run."
                );
              }

              acceptedAnswer ??= answer;

              return { ok: true as const };
            }),
        }),
      },
      ...(providerOptions && { providerOptions }),
    };

    let result;

    try {
      result = await this.dependencies.generateText(generationOptions);
    } catch (error) {
      if (!ToolChoiceViolationError.isInstance(error)) throw error;

      // SDK 7 throws before returning steps when a required tool call is missing.
      result = { steps: [], finishReason: error.finishReason };
    }

    const steps = result.steps ?? [];
    diagnostics.steps ??= steps.length;
    Object.assign(diagnostics, counts);

    if (toolFailed) {
      diagnostics.readReason = toolFailureReason;

      // Typed app errors (storage, validation) pass through so the cause stays visible.
      if (toolFailure instanceof BaseAppError) throw toolFailure;

      throw new AgentValidationError(`${policyType} research tool failed`);
    }

    if (steps.some((step) => step.content.some((part) => part.type === "tool-error"))) {
      // A tool-error without a thrown execute error means the model's tool input was rejected.
      throw fail("tool_input_invalid", `${policyType} research tool input was invalid`);
    }

    if (result.finishReason === "length") {
      throw new AgentValidationError(
        `${policyType} answer was truncated at the output token limit`
      );
    }

    const lastStep = steps.at(-1);
    const endedOnToolCall = lastStep?.content.some((part) => part.type === "tool-call") ?? false;

    if (acceptedAnswer === undefined && steps.length >= maxSteps && endedOnToolCall) {
      throw fail("step_limit_reached", `${policyType} step limit reached before answer submission`);
    }

    if (counts.successfulReads === 0) {
      throw fail(
        "no_successful_reads",
        `${policyType} model did not successfully read any documents`
      );
    }

    if (acceptedAnswer === undefined) {
      throw fail("no_accepted_answer", `${policyType} model did not submit an accepted answer`);
    }

    this.logger.info(
      `${policyType} tool-reading call successful`,
      toLoggableToolReadDiagnostics(diagnostics)
    );

    return acceptedAnswer;
  }
}
