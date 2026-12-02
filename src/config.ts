/**
 * src/config.ts
 *
 * Application configuration
 *
 * Top-level declarations:
 * - AppConfig: Overall application configuration interface
 * - STATIC_AUTHORIZATION_POLICY: Code-reviewed sender allowlist
 * - createConfig: Creates configuration with optional test overrides
 */

interface LLMModelConfig {
  model: string;
  temperature: number;
  maxOutputTokens: number;
}

interface LLMConfig {
  models: {
    primeFoo: LLMModelConfig;
    leaveFoo: LLMModelConfig;
    paceFoo: LLMModelConfig;
    doadFoo: LLMModelConfig;
    qroFoo: LLMModelConfig;
    memoryFoo: LLMModelConfig;
  };
}

export interface AuthorizationConfig {
  authorizedDomains: string[];
  authorizedEmails: string[];
}

const STATIC_AUTHORIZATION_POLICY: Readonly<AuthorizationConfig> = {
  authorizedDomains: ["forces.gc.ca"],
  authorizedEmails: ["luffy@luffy.email", "munshi@dhaliwal.info"],
};

interface EmailConfig {
  agentFromEmail: string;
  monitoredAddresses: string[];
}

// Four model selections: main conversation, feedback notes, policy research and memory.

// Main: Prime Foo's multi-turn coordination, tool use and policy replies.
const MAIN_MODEL: LLMModelConfig = {
  model: "@cf/zai-org/glm-5.3",
  temperature: 0,
  maxOutputTokens: 16384,
};

// Feedback notes: PaceFoo's notes, which Prime Foo sends verbatim.
// Gemini 4 Neon through OpenRouter, routed by AI Gateway with its stored OpenRouter key.
// Temperature 1 follows Google's guidance for Gemini 3+ models; lower values can cause looping.
const FEEDBACK_NOTES_MODEL: LLMModelConfig = {
  model: "openrouter/google/gemini-4-neon",
  temperature: 1,
  maxOutputTokens: 16384,
};

// Research: leave, DOAD and QR&O document reading and cited answers for Prime Foo.
const RESEARCH_MODEL: LLMModelConfig = {
  model: "@cf/deepseek-ai/deepseek-v4.1-flash-1017",
  temperature: 0,
  maxOutputTokens: 16384,
};

// Memory: MemoryFoo's update-or-unchanged decision after successful replies.
const MEMORY_MODEL: LLMModelConfig = {
  model: "@cf/zai-org/glm-5.3",
  temperature: 0,
  maxOutputTokens: 16384,
};

// Overall application configuration interface
export interface AppConfig {
  email: EmailConfig;
  authorization: AuthorizationConfig;
  llm: LLMConfig;
}

/** Creates configuration from code-reviewed policy with explicit test overrides. */
export function createConfig(_env?: Env, overrides?: Partial<AppConfig>): AppConfig {
  const authorization = overrides?.authorization ?? {
    authorizedDomains: [...STATIC_AUTHORIZATION_POLICY.authorizedDomains],
    authorizedEmails: [...STATIC_AUTHORIZATION_POLICY.authorizedEmails],
  };

  const defaultModels = {
    primeFoo: { ...MAIN_MODEL },
    paceFoo: { ...FEEDBACK_NOTES_MODEL },
    leaveFoo: { ...RESEARCH_MODEL },
    doadFoo: { ...RESEARCH_MODEL },
    qroFoo: { ...RESEARCH_MODEL },
    memoryFoo: { ...MEMORY_MODEL },
  };

  return {
    email: overrides?.email ?? {
      agentFromEmail: "agent@caf-gpt.com",
      monitoredAddresses: ["agent@caf-gpt.com", "pacenote@caf-gpt.com"],
    },
    authorization,
    llm: { models: overrides?.llm?.models ?? defaultModels },
  };
}
