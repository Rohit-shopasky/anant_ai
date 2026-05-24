/**
 * Universal Agent Node
 *
 * A single agent that handles ALL user queries with reasoning capability.
 * Uses Gemini function-calling to dynamically select and chain tools
 * across all domains (leads, appointments, patients, doctors, communication).
 *
 * Multi-org aware — fetches org name from DB and uses it in prompts.
 */

import { ChatGoogleGenerativeAI } from '@langchain/google-genai'
import { HumanMessage, SystemMessage, AIMessage, ToolMessage } from '@langchain/core/messages'
import { CopilotGraphState } from '../graph/state'
import { executeTool } from '../tools/registry'
import { UserProfile } from '../../typings'
import { LoggerProvider } from '../../provider'
import { copilotConfig } from '../config'
import { MedicalTools } from '../../mcp/tools/medicalTools'
import CopilotBookingTools from '../tools/CopilotBookingTools.json'
import { getUniversalSystemPrompt } from '../utils/promptLoader'
import { OrganizationConfigurationService } from '../../service'
import mongoose from 'mongoose'

const logger = LoggerProvider.Instance.logger

/** Per-org LLM cache — each org has its own Gemini API key from super admin config */
const llmCache = new Map<string, { llm: ChatGoogleGenerativeAI; createdAt: number }>()
const LLM_CACHE_TTL = 10 * 60 * 1000 // 10 minutes

export async function getLLMForOrg(orgId: any): Promise<ChatGoogleGenerativeAI> {
  const orgIdStr = String(orgId)
  const cached = llmCache.get(orgIdStr)

  if (cached && Date.now() - cached.createdAt < LLM_CACHE_TTL) {
    return cached.llm
  }

  // Fetch Gemini API key from org configuration (same as super admin's GET /organization/:orgId/configuration)
  const orgConfig = await OrganizationConfigurationService.Instance.getOrganizationConfiguration(orgIdStr) as any
  const apiKey = orgConfig?.geminiAIConfiguration?.apiKey

  if (!apiKey) {
    throw new Error('Gemini API key not configured for this organization. Please add it in the super admin panel.')
  }

  const llm = new ChatGoogleGenerativeAI({
    model: copilotConfig.agentModel,
    temperature: copilotConfig.agentTemperature,
    apiKey,
  })

  llmCache.set(orgIdStr, { llm, createdAt: Date.now() })
  return llm
}

/**
 * Strip non-standard JSON Schema fields that Gemini rejects (e.g. "x-auto", "nullable", "default").
 * Gemini only accepts standard JSON Schema keywords.
 */
function sanitizeSchema(obj: any): any {
  if (Array.isArray(obj)) {
    return obj.map(sanitizeSchema)
  }
  if (obj && typeof obj === 'object') {
    const cleaned: any = {}
    for (const [key, value] of Object.entries(obj)) {
      if (key.startsWith('x-') || key === 'nullable' || key === 'default') continue
      cleaned[key] = sanitizeSchema(value)
    }
    return cleaned
  }
  return obj
}

/**
 * Build tool definitions for Gemini function-calling from MedicalTools JSON.
 * Strips non-standard schema fields that Gemini doesn't accept.
 */
/**
 * Build tool definitions for Gemini function-calling.
 * Replaces the main MCP's bookAppointment with the copilot-specific
 * multi-turn version so the main MCP schema stays untouched.
 */
function buildToolDefinitions(): any[] {
  const copilotOverrides = new Map(
    CopilotBookingTools.map((t: any) => [t.function.name, t]),
  )

  return MedicalTools.map((tool: any) => {
    const override = copilotOverrides.get(tool.function.name)
    const src = override || tool
    return {
      type: 'function',
      function: {
        name: src.function.name,
        description: src.function.description,
        parameters: sanitizeSchema(src.function.parameters),
      },
    }
  })
}

/**
 * Build conversation messages from history for context continuity.
 */
function buildHistoryMessages(conversationHistory: any[]): (HumanMessage | AIMessage)[] {
  if (!conversationHistory || conversationHistory.length === 0) return []

  return conversationHistory.slice(-10).map((msg: any) => {
    if (msg.role === 'user') {
      return new HumanMessage(msg.content)
    }
    return new AIMessage(msg.content)
  })
}

/** Simple in-memory cache for org names to avoid repeated DB lookups */
const orgNameCache = new Map<string, { name: string; fetchedAt: number }>()
const ORG_CACHE_TTL = 5 * 60 * 1000 // 5 minutes

/**
 * Fetch organization name from DB (with cache).
 */
async function getOrgName(orgId: any): Promise<string> {
  const orgIdStr = String(orgId)
  const cached = orgNameCache.get(orgIdStr)

  if (cached && Date.now() - cached.fetchedAt < ORG_CACHE_TTL) {
    return cached.name
  }

  try {
    const Organization = mongoose.model('Organization')
    const org = await Organization.findById(orgId).select('orgName').lean() as any
    const orgName = org?.orgName || 'Your Clinic'
    orgNameCache.set(orgIdStr, { name: orgName, fetchedAt: Date.now() })
    return orgName
  } catch (error: any) {
    logger.warn(`[UniversalAgent] Failed to fetch org name: ${error.message}`)
    return 'Your Clinic'
  }
}

/** Max iterations to prevent infinite tool-call loops */
const MAX_ITERATIONS = 6

/**
 * Extract a plain-text string from a LangChain message content value.
 * Gemini can return content as a string, an array of parts ([{type:'text', text}]),
 * or an empty array when only tool_calls were produced. Always returns a string.
 */
function extractText(content: any): string {
  if (content == null) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((p: any) => {
        if (typeof p === 'string') return p
        if (p && typeof p.text === 'string') return p.text
        return ''
      })
      .filter(Boolean)
      .join(' ')
      .trim()
  }
  return ''
}

/**
 * Heuristic: the user's first message is a data query that MUST resolve to a tool call.
 * Used to nudge Gemini once if it produced text on iteration 1 instead of calling a tool.
 */
const DATA_QUERY_PATTERN = /\b(leads?|appointments?|schedule|patients?|doctors?|reports?|follow.?up|tasks?|alerts?|whatsapp|messages?|book|cancel|reschedule|availability|slots?)\b/i
function shouldHaveCalledTool(message: string): boolean {
  return DATA_QUERY_PATTERN.test(message || '')
}

/**
 * Universal Agent Node - LangGraph node function
 *
 * Reasoning loop:
 * 1. Send user query + tool definitions to LLM
 * 2. If LLM returns tool calls -> execute them, feed results back
 * 3. Repeat until LLM returns a final text response (no more tool calls)
 * 4. Return aggregated results
 */
export async function universalAgentNode(state: CopilotGraphState): Promise<Partial<CopilotGraphState>> {
  const { userMessage, context, conversationHistory, conversationSummary } = state
  const userProfile: UserProfile = context?.userProfile

  logger.info(`[UniversalAgent] Processing: "${userMessage}"`)

  if (!userProfile) {
    return { error: 'Authentication required. No user profile found in context.' }
  }

  try {
    const llm = await getLLMForOrg(userProfile.orgId)
    const toolDefs = buildToolDefinitions()

    // Fetch org name for dynamic prompt
    const orgName = await getOrgName(userProfile.orgId)
    const systemPrompt = getUniversalSystemPrompt(conversationSummary || '', orgName)

    logger.info(`[UniversalAgent] Org: "${orgName}" (${userProfile.orgId})`)

    // Build message chain: system + history + current query
    const messages: any[] = [
      new SystemMessage(systemPrompt),
      ...buildHistoryMessages(conversationHistory || []),
      new HumanMessage(userMessage),
    ]

    const allToolsUsed: string[] = []
    const allToolResults: any[] = []
    let finalMessage = ''
    let iterations = 0
    let nudged = false

    // Bind tools once. ChatGoogleGenerativeAI ignores tools passed as
    // runtime call options — they only take effect via bindTools().
    const llmWithTools = (llm as any).bindTools(toolDefs)

    // Reasoning loop - keep calling tools until LLM gives a final text answer
    while (iterations < MAX_ITERATIONS) {
      iterations++
      logger.info(`[UniversalAgent] Iteration ${iterations}`)

      // Defensive: Gemini throws "System message should be the first one" if
      // any SystemMessage appears at index > 0. Drop strays before invoking,
      // and log so we can find the source if it happens.
      const stray = messages
        .map((m: any, i: number) => ({ type: m?._getType?.() ?? m?.type, i }))
        .filter((x) => x.i > 0 && x.type === 'system')
      if (stray.length) {
        logger.warn(`[UniversalAgent] Dropping stray SystemMessage(s) at indexes ${stray.map((s) => s.i).join(',')}`)
        for (let i = messages.length - 1; i > 0; i--) {
          const t = (messages[i] as any)?._getType?.() ?? (messages[i] as any)?.type
          if (t === 'system') messages.splice(i, 1)
        }
      }

      const response = await llmWithTools.invoke(messages)

      const content = response.content
      const toolCalls = (response as any).tool_calls || (response as any).additional_kwargs?.tool_calls

      // If no tool calls, LLM has produced a final text response
      if (!toolCalls || toolCalls.length === 0) {
        const text = extractText(content)

        // One-shot nudge: if Gemini skipped the tool call on a data query
        // (a known intermittent 2.5-flash behavior), force a retry with
        // an explicit user-style instruction before accepting the text
        // answer. Must be a HumanMessage, not a SystemMessage — Gemini
        // rejects system messages anywhere except position 0.
        if (!nudged && iterations === 1 && shouldHaveCalledTool(userMessage)) {
          logger.warn(`[UniversalAgent] Iteration 1 produced text on data query — nudging for tool call`)
          messages.push(new AIMessage({ content: text || '' }))
          messages.push(new HumanMessage(
            `That reply did not call a tool. My message ("${userMessage}") is a data query — ` +
            `please call the matching tool now (getLeadList, getAppointments, listPatient, listDoctors, etc.) ` +
            `instead of replying with text.`,
          ))
          nudged = true
          continue
        }

        finalMessage = text
        logger.info(`[UniversalAgent] Final response after ${iterations} iterations`)
        break
      }

      // Normalize tool calls — Gemini's response shape varies (.tool_calls vs
      // .additional_kwargs.tool_calls; .args vs .function.arguments). Build a
      // single canonical list with stable IDs we control so the AIMessage
      // pushed back and the ToolMessage responses stay in sync.
      const normalizedCalls: { id: string; name: string; args: any }[] = toolCalls.map(
        (tc: any, i: number) => {
          const name = tc.name || tc.function?.name
          let args: any = {}
          try {
            const rawArgs = tc.args ?? tc.function?.arguments
            args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs || {}
          } catch {
            logger.warn(`[UniversalAgent] Failed to parse args for ${name}`)
          }
          const id = tc.id || tc.function?.id || `call_${name}_${iterations}_${i}`
          return { id, name, args }
        },
      )

      // Push the assistant's tool-call turn back into history using the
      // canonical LangChain shape (AIMessage with tool_calls). Mixing this
      // with HumanMessage for the result — as the old code did — made
      // Gemini lose the call→result mapping and intermittently emit
      // empty content on the next turn.
      messages.push(new AIMessage({
        content: extractText(content),
        tool_calls: normalizedCalls.map((c) => ({
          id: c.id,
          name: c.name,
          args: c.args,
          type: 'tool_call' as const,
        })),
      }))

      // Execute each tool and feed the result back as a ToolMessage keyed
      // by the same id, so the LLM can pair each call with its response.
      for (const call of normalizedCalls) {
        logger.info(`[UniversalAgent] Calling tool: ${call.name}`, { args: call.args })
        allToolsUsed.push(call.name)

        const toolResult = await executeTool(call.name, call.args, userProfile, {
          sessionId: context?.sessionId,
        })
        allToolResults.push({ tool: call.name, args: call.args, result: toolResult })

        messages.push(new ToolMessage({
          content: typeof toolResult === 'string' ? toolResult : JSON.stringify(toolResult),
          tool_call_id: call.id,
          name: call.name,
        }))
      }
    }

    if (iterations >= MAX_ITERATIONS && !finalMessage) {
      logger.warn(`[UniversalAgent] Hit max iterations (${MAX_ITERATIONS})`)
      finalMessage = 'I processed your request but reached the complexity limit. Here are the results I found.'
    }

    // Always use the LLM's final reasoned response as the primary result.
    // The LLM has seen all tool results and performed filtering/analysis/counting.
    // Raw tool data is included for frontend rendering if needed.
    const primaryResult = finalMessage
      ? {
          message: finalMessage,
          ...(allToolResults.length > 0 && { rawData: allToolResults.map(r => r.result) }),
          _debug: {
            iterations,
            toolsUsed: allToolsUsed,
            finalMessageLength: finalMessage.length,
            finalMessagePreview: finalMessage.slice(0, 100),
          },
        }
      : allToolResults.length === 1
        ? allToolResults[0].result
        : { steps: allToolResults }

    logger.info(`[UniversalAgent] Done. Tools used: ${allToolsUsed.join(', ') || 'none'}`)

    return {
      agentResponse: {
        success: true,
        agent: 'UniversalAgent',
        result: primaryResult,
      },
      toolsUsed: allToolsUsed,
      selectedAgent: 'Universal',
    }
  } catch (error: any) {
    logger.error(`[UniversalAgent] Error: ${error.message}`)
    return { error: error.message }
  }
}
