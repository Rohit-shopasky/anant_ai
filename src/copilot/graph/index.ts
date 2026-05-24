/**
 * LangGraph StateGraph Builder
 *
 * Uses Annotation-based state definition (LangGraph 1.1.x API).
 *
 * Flow:
 * START -> Universal Agent -> Humanizer -> Formatter -> END
 *
 * The universal agent handles ALL queries with reasoning and tool-calling.
 * No routing needed — one agent with access to all MCP tools.
 */

import { StateGraph, END, START } from '@langchain/langgraph'
import { CopilotStateAnnotation, CopilotGraphState } from './state'
import { universalAgentNode } from '../agents/universal.agent'
import { humanizerNode, responseFormatterNode } from '../agents/humanizer'
import { LoggerProvider } from '../../provider'

const logger = LoggerProvider.Instance.logger

/**
 * Build the compiled StateGraph
 */
function buildGraph() {
  const workflow: any = new StateGraph(CopilotStateAnnotation)

  // Add nodes — simple linear flow
  workflow.addNode('agent', universalAgentNode)
  workflow.addNode('humanizer', humanizerNode)
  workflow.addNode('formatter', responseFormatterNode)

  // START -> agent -> humanizer -> formatter -> END
  workflow.addEdge(START, 'agent')
  workflow.addEdge('agent', 'humanizer')
  workflow.addEdge('humanizer', 'formatter')
  workflow.addEdge('formatter', END)

  return workflow.compile()
}

/**
 * LangGraph Orchestrator
 * Singleton class that manages the graph lifecycle and processes queries.
 */
class LangGraphOrchestrator {
  private name: string
  private graph: ReturnType<typeof buildGraph> | null
  private requestCount: number

  constructor() {
    this.name = 'LangGraphOrchestrator'
    this.graph = null
    this.requestCount = 0
  }

  private getGraph() {
    if (!this.graph) {
      logger.info('[LangGraph] Building graph...')
      this.graph = buildGraph()
      logger.info('[LangGraph] Graph ready')
    }
    return this.graph
  }

  /**
   * Process a user message through the graph.
   * @param message - The user's query
   * @param context - Request context including userProfile and conversationHistory
   */
  async process(message: string, context: any = {}) {
    const requestId = ++this.requestCount
    const startTime = Date.now()

    logger.info(`[LangGraph] Request #${requestId} - INPUT: "${message}"`)

    try {
      const graph = this.getGraph()

      // Extract conversation history and summary from context if provided
      const conversationHistory = context.conversationHistory || []
      const conversationSummary = context.conversationSummary || ''

      // Build messages array including history
      const messages = [
        ...conversationHistory.map((msg: any) => ({
          role: msg.role,
          content: msg.content,
        })),
        { role: 'user', content: message },
      ]

      const initialState = {
        userMessage: message,
        context,
        messages,
        conversationHistory,
        conversationSummary,
      }

      if (conversationHistory.length > 0) {
        logger.info(`[LangGraph] #${requestId} - Including ${conversationHistory.length} history messages`)
      }

      const result = (await graph.invoke(initialState)) as any as CopilotGraphState
      const duration = Date.now() - startTime

      logger.info(
        `[LangGraph] #${requestId} TOOLS: ${result.toolsUsed?.join(', ') || 'none'}, DURATION: ${duration}ms`,
      )

      const response = result.finalResponse || {
        success: false,
        orchestrator: 'LangGraph',
        error: 'No response generated',
      }

      if (response.metadata) {
        response.metadata.requestId = requestId
        response.metadata.processingTime = duration
      }

      return response
    } catch (error: any) {
      const duration = Date.now() - startTime
      logger.error(`[LangGraph] #${requestId} ERROR: ${error.message} (${duration}ms)`)

      return {
        success: false,
        orchestrator: 'LangGraph',
        error: error.message,
        metadata: {
          requestId,
          processingTime: duration,
          timestamp: new Date().toISOString(),
        },
      }
    }
  }

  getMetadata() {
    return {
      name: this.name,
      type: 'LangGraph StateGraph',
      nodes: ['agent', 'humanizer', 'formatter'],
      requestCount: this.requestCount,
    }
  }
}

// Export singleton
export const langGraphOrchestrator = new LangGraphOrchestrator()
