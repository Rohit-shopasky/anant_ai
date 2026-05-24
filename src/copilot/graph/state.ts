/**
 * LangGraph State Schema
 * Uses the Annotation API for LangGraph 1.1.x
 *
 * Defines the state that flows through the graph.
 * Simplified for universal agent — no routing needed.
 */

import { Annotation } from '@langchain/langgraph'

export interface AgentResponse {
  success: boolean
  agent: string
  result: any
}

export interface FinalResponse {
  success: boolean
  orchestrator: string
  message?: string
  result?: any
  error?: string
  metadata?: Record<string, any>
}

export const CopilotStateAnnotation = Annotation.Root({
  // Input
  messages: Annotation<any[]>({
    reducer: (prev, next) => [...(prev || []), ...(next || [])],
    default: () => [],
  }),
  userMessage: Annotation<string>({
    reducer: (_, next) => next,
    default: () => '',
  }),
  context: Annotation<any>({
    reducer: (_, next) => next,
    default: () => ({}),
  }),
  // Conversation history from previous turns
  conversationHistory: Annotation<any[]>({
    reducer: (_, next) => next,
    default: () => [],
  }),
  // Brief conversation summary string: "USER: show me leads, AI: Found 4 leads"
  conversationSummary: Annotation<string>({
    reducer: (_, next) => next,
    default: () => '',
  }),

  // Processing
  selectedAgent: Annotation<string | null>({
    reducer: (_, next) => next,
    default: () => 'Universal',
  }),
  agentResponse: Annotation<AgentResponse | null>({
    reducer: (_, next) => next,
    default: () => null,
  }),
  toolsUsed: Annotation<string[]>({
    reducer: (prev, next) => [...(prev || []), ...(next || [])],
    default: () => [],
  }),

  // Humanized response
  humanizedMessage: Annotation<string | null>({
    reducer: (_, next) => next,
    default: () => null,
  }),

  // Output
  finalResponse: Annotation<FinalResponse | null>({
    reducer: (_, next) => next,
    default: () => null,
  }),
  error: Annotation<string | null>({
    reducer: (_, next) => next,
    default: () => null,
  }),
})

/** Type representing the graph state at runtime */
export type CopilotGraphState = typeof CopilotStateAnnotation.State
