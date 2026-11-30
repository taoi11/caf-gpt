/**
 * src/agents/sub-agents/LeaveFooAgent.ts
 *
 * Sub-agent for leave policy research using R2 document retrieval and AI
 *
 * Top-level declarations:
 * - LeaveFooAgent: Answers leave policy questions using R2 documents and AI
 * - research: Processes research requests for leave policy questions
 */

import { getSafeErrorMetadata } from "../../Logger";
import type { ResearchRequest } from "../../types";
import { BaseAgent } from "../utils/BaseAgent";

/** Answers leave questions using the leave policy from R2. */
export class LeaveFooAgent extends BaseAgent {
  async research(request: ResearchRequest): Promise<string> {
    const startTime = Date.now();

    try {
      this.logger.info("Starting leave_foo research");

      if (!request.question || request.question.trim().length === 0) {
        throw new Error("Empty research question provided");
      }

      const leavePolicy = await this.docRetriever.getDocument("leave", "leave_policy_2025.md");

      const response = await this.callLangChain({
        ...this.config.llm.models.leaveFoo,
        promptName: "leave_foo_research",
        variables: {
          leave_policy: leavePolicy,
          user_input: request.question,
        },
      });

      this.logger.performance("leave_foo research", startTime, {
        questionLength: request.question.length,
      });

      return response;
    } catch (error) {
      this.logger.error("leave_foo research failed", {
        processingTime: Date.now() - startTime,
        questionLength: request.question?.length ?? 0,
        ...getSafeErrorMetadata(error),
      });
      throw error;
    }
  }
}
