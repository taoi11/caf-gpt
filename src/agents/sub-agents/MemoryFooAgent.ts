/**
 * src/agents/sub-agents/MemoryFooAgent.ts
 *
 * Sub-agent for updating user memory after email exchanges
 *
 * Top-level declarations:
 * - hasUnsupportedMemoryTool: Stops a run on any unknown tool call
 * - MemoryUpdateResult: Result of memory update operation
 * - MemoryFooAgent: Updates user memory based on email exchanges
 * - updateMemory: Processes email exchange and returns updated memory or unchanged signal
 */

import { stepCountIs, type StepResult, tool, type ToolSet } from "ai";
import { getSafeErrorMetadata } from "../../Logger";
import { MemoryUnchangedToolInputSchema, MemoryUpdateToolInputSchema } from "../../schemas";
import { MEMORY_MAX_CONTENT_LENGTH } from "../memoryPolicy";
import { BaseAgent, createProviderOptions } from "../utils/BaseAgent";

const UPDATE_MEMORY_TOOL = "update_memory";
const LEAVE_MEMORY_UNCHANGED_TOOL = "leave_memory_unchanged";
const MEMORY_UPDATE_MAX_STEPS = 3;

// DND 2277-E uses one letter and eight digits; the memory prompt also shows the spaced 2-3-3 form.
const SERVICE_NUMBER_PATTERN = /\b[A-Z](?:\d{8}|\d{2} \d{3} \d{3})\b/i;

/** Finds unsupported tool calls, including calls the SDK could not validate or execute. */
function hasUnsupportedMemoryTool<Tools extends ToolSet>({
  steps,
}: {
  steps: StepResult<Tools>[];
}): boolean {
  return steps.some((step) =>
    step.toolCalls.some(
      ({ toolName }) => toolName !== UPDATE_MEMORY_TOOL && toolName !== LEAVE_MEMORY_UNCHANGED_TOOL
    )
  );
}

/** Result of memory update operation. */
export interface MemoryUpdateResult {
  updated: boolean;
  content?: string;
}

/** Updates user memory based on email exchanges. */
export class MemoryFooAgent extends BaseAgent {
  /** Analyzes the sent reply and inbound email against the current memory narrative. */
  async updateMemory(
    currentMemory: string,
    emailContext: string,
    agentReply: string
  ): Promise<MemoryUpdateResult> {
    const startTime = Date.now();

    try {
      this.logger.info("Starting memory update analysis");

      if (!emailContext || emailContext.trim().length === 0) {
        this.logger.warn("Empty email context provided, skipping memory update");

        return { updated: false };
      }

      if (!agentReply || agentReply.trim().length === 0) {
        this.logger.warn("Empty agent reply provided, skipping memory update");

        return { updated: false };
      }

      const emailExchange = `<user_email>
${emailContext}
</user_email>

<agent_reply>
${agentReply}
</agent_reply>`;

      const memoryContext =
        currentMemory.trim().length > 0 ? currentMemory : "No prior interaction history.";

      const modelConfig = this.config.llm.models.memoryFoo;

      const rendered = await this.promptManager.renderPrompt("memory_foo", {
        current_memory: memoryContext,
        user_input: emailExchange,
      });

      const providerOptions = createProviderOptions(modelConfig.model);

      const memoryProviderOptions = providerOptions?.openai
        ? {
            ...providerOptions,
            openai: {
              ...providerOptions.openai,
              parallelToolCalls: false,
            },
          }
        : providerOptions;

      let recorded: MemoryUpdateResult | undefined;
      let extraDecision = false;

      const assertDecisionNotRecorded = () => {
        if (recorded !== undefined) {
          extraDecision = true;
          throw new Error("Memory decision already recorded");
        }
      };

      const generationOptions = {
        model: this.getCachedModel(modelConfig.model),
        system: rendered.system,
        prompt: rendered.user,
        temperature: modelConfig.temperature,
        maxOutputTokens: modelConfig.maxOutputTokens,
        stopWhen: [
          stepCountIs(MEMORY_UPDATE_MAX_STEPS),
          hasUnsupportedMemoryTool,
          () => recorded !== undefined,
        ],
        tools: {
          [UPDATE_MEMORY_TOOL]: tool({
            description:
              "Update the user's memory when the exchange contains new information worth remembering.",
            inputSchema: MemoryUpdateToolInputSchema,
            execute: async ({ content }: { content: string }) => {
              assertDecisionNotRecorded();

              if (content.length > MEMORY_MAX_CONTENT_LENGTH) {
                throw new Error(
                  `Memory content is ${content.length} characters; maximum is ${MEMORY_MAX_CONTENT_LENGTH}. Rewrite the full narrative shorter.`
                );
              }

              if (SERVICE_NUMBER_PATTERN.test(content)) {
                throw new Error(
                  "Memory content contains a CAF service number. Rewrite the full narrative without service numbers."
                );
              }

              recorded = { updated: true, content };

              return "accepted";
            },
          }),
          [LEAVE_MEMORY_UNCHANGED_TOOL]: tool({
            description: "Leave the user's memory unchanged when there is nothing new to remember.",
            inputSchema: MemoryUnchangedToolInputSchema,
            execute: async () => {
              assertDecisionNotRecorded();
              recorded = { updated: false };

              return "unchanged";
            },
          }),
        },
        toolChoice: "required" as const,
        ...(memoryProviderOptions && { providerOptions: memoryProviderOptions }),
      };

      const result = await this.dependencies.generateText(generationOptions);

      const steps = result.steps ?? [];

      if (hasUnsupportedMemoryTool({ steps })) {
        throw new Error("Memory update model called an unsupported tool");
      }

      // The SDK can resolve with invalid or failed calls that never set recorded.
      if (extraDecision || steps.some((step) => step.toolCalls.length > 1)) {
        throw new Error("Memory decision already recorded");
      }

      if (!recorded) {
        throw new Error("Memory update model did not complete a recognized memory tool");
      }

      this.logger.performance("memory update analysis", startTime, {
        updated: recorded.updated,
        contentLength: recorded.content?.length,
      });

      return recorded;
    } catch (error) {
      this.logger.error("Memory update analysis failed", {
        processingTime: Date.now() - startTime,
        ...getSafeErrorMetadata(error),
      });
      throw error;
    }
  }
}
