/**
 * src/agents/sub-agents/PaceFooAgent.ts
 *
 * Sub-agent for generating feedback notes based on rank competencies
 *
 * Top-level declarations:
 * - PaceFooAgent: Generates feedback notes for CAF members using rank-specific competencies
 * - generateNote: Generates a feedback note based on rank and context
 */

import { getSafeErrorMetadata } from "../../Logger";
import { BaseAgent } from "../utils/BaseAgent";

const VALID_RANKS = new Set(["cpl", "mcpl", "sgt", "wo"]);

/** Generates a note from rank competencies and examples. */
export class PaceFooAgent extends BaseAgent {
  /** Validate rank and context, fetch both documents, then generate the note. */
  async generateNote(rank: string, context: string): Promise<string> {
    const startTime = Date.now();

    try {
      this.logger.info("Starting pacenote generation");

      if (!context || context.trim().length === 0) throw new Error("Empty context provided");
      const effectiveRank = rank.toLowerCase();

      if (!VALID_RANKS.has(effectiveRank)) throw new Error("Unknown rank provided");

      const [competencies, examples] = await Promise.all([
        this.docRetriever.getDocument("paceNote", `${effectiveRank}.md`),
        this.docRetriever.getDocument("paceNote", "examples.md"),
      ]);

      const response = await this.callLangChain({
        ...this.config.llm.models.paceFoo,
        promptName: "pace_foo_research",
        variables: {
          rank: effectiveRank.toUpperCase(),
          competencies,
          examples,
          user_input: context,
        },
      });

      this.logger.performance("pacenote generation", startTime, {
        contextLength: context.length,
      });

      return response;
    } catch (error) {
      this.logger.error("pacenote generation failed", {
        processingTime: Date.now() - startTime,
        contextLength: context.length,
        ...getSafeErrorMetadata(error),
      });
      throw error;
    }
  }
}
