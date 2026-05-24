/**
 * Copilot Configuration
 *
 * Centralized model and behavior settings for copilot LLM calls.
 * Uses gemini-2.5-flash for the universal agent.
 */

export const copilotConfig = {
  /** Model for the universal agent (reasoning + tool-calling) */
  agentModel: 'gemini-2.5-flash' as const,
  agentTemperature: 0,

  /** Model for the CopilotKit runtime adapter */
  runtimeModel: 'gemini-2.5-flash' as const,
}
