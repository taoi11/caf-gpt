/**
 * src/agents/utils/PromptManager.ts
 *
 * Prompt manager for loading prompt assets and rendering variable placeholders
 *
 * Top-level declarations:
 * - PromptManager: Manages loading of prompts and caching raw prompt strings
 * - getPrompt: Loads raw prompt content from static assets by name
 * - renderPrompt: Renders system prompt placeholders and user input payload
 */

import { getSafeErrorMetadata, Logger } from "../../Logger";

interface RenderedPrompt {
  system: string;
  user: string;
}

/** Loads, caches and renders prompts from the bound Worker assets. */
export class PromptManager {
  private logger = Logger.getInstance();
  private promptCache = new Map<string, string>();

  constructor(private assets: Fetcher) {}

  async getPrompt(promptName: string): Promise<string> {
    const cached = this.promptCache.get(promptName);

    if (cached) {
      this.logger.debug("Returning cached prompt", { promptName });

      return cached;
    }

    try {
      const assetResponse = await this.assets.fetch(
        new Request(`https://assets.local/prompts/${promptName}.md`)
      );

      if (assetResponse.ok) {
        const content = await assetResponse.text();

        if (content.trim()) {
          this.promptCache.set(promptName, content);
          this.logger.debug("Loaded prompt from static assets", { promptName });

          return content;
        }
      }
    } catch (error) {
      this.logger.warn("Failed to load prompt from static assets", {
        promptName,
        ...getSafeErrorMetadata(error),
      });
    }

    throw new Error(`Prompt '${promptName}' not found in static assets`);
  }

  // Render prompt variables and return system+user strings for model calls
  async renderPrompt(
    promptName: string,
    variables: Record<string, string | undefined>
  ): Promise<RenderedPrompt> {
    const rawPrompt = await this.getPrompt(promptName);
    const user = variables.user_input ?? "";

    const system = rawPrompt.replaceAll(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) =>
      key === "user_input" ? "" : (variables[key] ?? match)
    );

    return { system, user };
  }
}
