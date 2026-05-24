/**
 * CopilotKit Actions
 *
 * Single gateway action that forwards ALL queries to LangGraph.
 * The LLM MUST call processQuery for any data-related question.
 */

import { langGraphOrchestrator } from './graph'
import { LoggerProvider } from '../provider'
import { CopilotSessionService, resolveCardType } from './session.service'
import { getCopilotSessionId, getCopilotUserProfile } from './runtime'
import { runEditLeadTool } from './tools/editLead.handler'
import {
  BookAppointmentResult,
  handleBookingAction,
  runBookAppointmentConfirmTool,
  runBookAppointmentTool,
  summarizeBookingPayload,
  tryParseBookingAction,
} from './tools/bookAppointment.handler'
import { extractIdentifier, looksLikeFreshIntent } from './utils/extractors'

const logger = LoggerProvider.Instance.logger

/**
 * If the universal agent called the editLead tool, its structured
 * `{ toolName, cardType, rawData, message }` envelope is buried inside
 * the agent's primaryResult.rawData array. Pull it out so the response
 * surfaces cardType correctly to the frontend.
 */
function extractEditLeadEnvelope(
  result: any,
): { toolName: string; cardType: string; rawData: any } | null {
  const tools: string[] = result?.metadata?.toolsUsed || []
  if (!tools.includes('editLead')) return null

  const inner = result?.result?.result
  // primaryResult shape from universal agent: { message, rawData: [...] }
  const candidates: any[] = []
  if (inner?.rawData && Array.isArray(inner.rawData)) candidates.push(...inner.rawData)
  if (inner && inner.toolName === 'editLead') candidates.push(inner)

  for (const c of candidates) {
    if (c && c.toolName === 'editLead' && c.cardType) {
      return { toolName: c.toolName, cardType: c.cardType, rawData: c.rawData }
    }
  }
  return null
}

/**
 * Same as extractEditLeadEnvelope but for the bookAppointment tool — the
 * universal agent can also kick off the booking flow (e.g. on "book an
 * appointment"), and its multi-card envelope is buried the same way.
 * Returns the envelope including the persist flag.
 */
function extractBookAppointmentEnvelope(
  result: any,
): { toolName: string; cardType: string; rawData: any; persist: boolean; message?: string } | null {
  const tools: string[] = result?.metadata?.toolsUsed || []
  if (!tools.includes('bookAppointment')) return null

  const inner = result?.result?.result
  const candidates: any[] = []
  if (inner?.rawData && Array.isArray(inner.rawData)) candidates.push(...inner.rawData)
  if (inner && inner.toolName === 'bookAppointment') candidates.push(inner)

  for (const c of candidates) {
    if (c && c.toolName === 'bookAppointment' && c.cardType) {
      return {
        toolName: c.toolName,
        cardType: c.cardType,
        rawData: c.rawData,
        persist: c.persist !== false,
        message: c.message,
      }
    }
  }
  return null
}

/**
 * Main Gateway Action
 * All user queries go through this single action to LangGraph.
 */
export const processQueryAction = {
  name: 'processQuery',
  description: `MANDATORY: You MUST call this action for ANY question about data.

This action connects to the clinic's database. Without calling this action, you have NO access to any data.

ALWAYS CALL THIS ACTION — pass the user's exact message as \`query\` — FOR:
- ANY mention of: lead, leads, appointment, appointments, schedule, patient, patients, doctor, doctors, task, tasks, alert, alerts, follow-up, report, WhatsApp, message
- ANY of the verbs: show, show me, list, get, fetch, view, display, give me, provide, find, search, tell me about, what are, how many, any
- Examples that ALL require processQuery on the very first turn:
    "show me leads", "show leads", "leads", "list leads", "all leads"
    "show me appointments", "show appointments", "appointments", "today's appointments", "schedule"
    "show patients", "patients", "list doctors", "doctors"
    "my tasks", "show alerts"
- DO NOT reply with text alone for any of the above. Call processQuery FIRST, every time.
- DO NOT ask the user for a phone number, doctor, status, or date before calling — those are optional, the action handles them.

YOU HAVE NO DATA WITHOUT THIS ACTION.

The query parameter should contain the user's exact request, verbatim.`,
  parameters: [
    {
      name: 'query',
      type: 'string',
      description: "The user's exact query or request. Pass the user's message directly.",
      required: true,
    },
  ],
  handler: async ({ query }: { query: string }, context?: any) => {
    const startTime = Date.now()
    logger.info(`[CopilotAction] processQuery called with: "${query}"`)

    // Get session context from AsyncLocalStorage
    const sessionId = getCopilotSessionId()
    const userProfile = context?.userProfile || getCopilotUserProfile()

    try {
      // Load conversation history if session exists
      let conversationHistory: any[] = []
      if (sessionId) {
        conversationHistory = await CopilotSessionService.getConversationHistory(sessionId)
      }

      // ── Step 4: pre-LLM JSON action intercept ──
      // The booking form posts a JSON payload back via copilot. Catch it
      // here so it never hits the LLM (deterministic + token-saving).
      // We persist a human-readable summary instead of the raw JSON blob.
      const bookingActionPayload = tryParseBookingAction(query)
      if (bookingActionPayload && userProfile) {
        if (sessionId) {
          await CopilotSessionService.saveUserMessage(
            sessionId,
            userProfile.userId,
            summarizeBookingPayload(bookingActionPayload),
          )
        }
        const bookingResult = await handleBookingAction(
          bookingActionPayload,
          userProfile,
          sessionId,
        )
        return await respondWithBookingEnvelope(bookingResult, sessionId, userProfile, query, startTime, ['bookAppointment'])
      }

      // Save the user message (regular path)
      if (sessionId && userProfile) {
        await CopilotSessionService.saveUserMessage(sessionId, userProfile.userId, query)
      }

      // ── Multi-turn flow short-circuit ──
      // If the previous assistant turn left a pending tool on the session
      // (e.g. asked "which lead?"), route this user message straight to
      // that tool instead of doing intent classification through the LLM.
      let pending: { toolName: string | null; context: any } = { toolName: null, context: null }
      if (sessionId) {
        pending = await CopilotSessionService.getPendingTool(sessionId)
      }

      // Fresh-intent guard: if the user abandoned mid-flow and typed a
      // brand-new task ("show all leads"), drop the pending state and
      // let the LLM re-route. Only kicks in for plausible natural-language
      // queries — bare numbers / yes-no replies still continue the flow.
      // (Booking-confirm gets a special pass on yes/no via parser.)
      if (
        pending.toolName &&
        pending.toolName !== 'bookAppointmentConfirm' &&
        looksLikeFreshIntent(query) &&
        sessionId
      ) {
        await CopilotSessionService.clearPendingTool(sessionId)
        pending = { toolName: null, context: null }
      }

      if (pending.toolName === 'bookAppointment' && userProfile) {
        // Selection-list clicks send "Show lead details of X 919..." —
        // pull the bare identifier out before handing to the lookup.
        const identifier = extractIdentifier(query) ?? query
        const bookingResult = await runBookAppointmentTool(
          { identifier },
          userProfile,
          sessionId,
          pending.context,
        )
        return await respondWithBookingEnvelope(bookingResult, sessionId, userProfile, query, startTime, ['bookAppointment'])
      }

      if (pending.toolName === 'bookAppointmentConfirm' && userProfile) {
        const bookingResult = await runBookAppointmentConfirmTool(
          query,
          userProfile,
          sessionId,
          pending.context,
        )
        return await respondWithBookingEnvelope(bookingResult, sessionId, userProfile, query, startTime, ['bookAppointment'])
      }

      if (pending.toolName === 'editLead' && userProfile) {
        const persistedSearchBy =
          pending.context?.searchBy === 'leadNumber' || pending.context?.searchBy === 'mobileNumber'
            ? pending.context.searchBy
            : undefined
        const identifier = extractIdentifier(query) ?? query
        const editResult = await runEditLeadTool(
          { identifier, searchBy: persistedSearchBy },
          userProfile,
          sessionId!,
        )
        const duration = Date.now() - startTime
        logger.info(`[CopilotAction] pendingTool=editLead handled in ${duration}ms`)

        if (sessionId) {
          await CopilotSessionService.saveAssistantMessage(
            sessionId,
            userProfile.userId,
            editResult.message,
            { success: true, duration, pendingToolFlow: true },
            {
              toolName: editResult.toolName,
              cardType: editResult.cardType,
              rawData: editResult.rawData,
            },
          )
          await CopilotSessionService.bumpSessionCounters(sessionId, {
            firstUserMessage: query,
          })
        }

        return {
          success: true,
          message: editResult.message,
          toolName: editResult.toolName,
          cardType: editResult.cardType,
          rawData: editResult.rawData,
          data: editResult,
          metadata: {
            actionCalled: true,
            toolsUsed: ['editLead'],
            duration,
            pendingToolFlow: true,
            sessionId: sessionId?.toString(),
          },
        }
      }

      const result = await langGraphOrchestrator.process(query, {
        ...context,
        conversationHistory,
        sessionId,
      }) as any
      const duration = Date.now() - startTime

      logger.info(`[CopilotAction] Response in ${duration}ms`)

      const responseMessage = result.message || "Here's what I found:"

      // Save the AI response with card metadata.
      // editLead returns its own structured envelope inside the agent
      // result, so prefer that over the static tool→card map when present.
      let toolName: string | null = result.metadata?.toolsUsed?.[0] || null
      let cardType: string | null = resolveCardType(toolName)
      let rawData: any = result.result?.result || null

      const editEnvelope = extractEditLeadEnvelope(result)
      if (editEnvelope) {
        toolName = editEnvelope.toolName
        cardType = editEnvelope.cardType
        rawData = editEnvelope.rawData
      }

      // bookAppointment can also be kicked off by the LLM; surface its
      // envelope (and respect its persist flag).
      let persistAssistant = true
      const bookEnvelope = extractBookAppointmentEnvelope(result)
      if (bookEnvelope) {
        toolName = bookEnvelope.toolName
        cardType = bookEnvelope.cardType
        rawData = bookEnvelope.rawData
        persistAssistant = bookEnvelope.persist
      }

      if (sessionId && userProfile) {
        await CopilotSessionService.saveAssistantMessage(
          sessionId,
          userProfile.userId,
          responseMessage,
          { success: result.success, duration },
          { toolName, cardType, rawData },
          { persist: persistAssistant },
        )
        await CopilotSessionService.bumpSessionCounters(sessionId, {
          firstUserMessage: query,
        })
      }

      return {
        success: result.success,
        message: responseMessage,
        toolName,
        cardType,
        rawData,
        data: result.result,
        metadata: {
          ...result.metadata,
          actionCalled: true,
          duration,
          sessionId: sessionId?.toString(),
        },
      }
    } catch (error: any) {
      logger.error(`[CopilotAction] Error: ${error.message}`)

      const errorMessage = `I encountered an issue while fetching data: ${error.message}. Please try again.`

      // Save error response too
      if (sessionId && userProfile) {
        await CopilotSessionService.saveAssistantMessage(sessionId, userProfile.userId, errorMessage, {
          error: error.message,
        })
      }

      return {
        success: false,
        message: errorMessage,
        error: error.message,
        actionCalled: true,
      }
    }
  },
}

/**
 * Build the standard response envelope for a booking-flow result, save
 * the assistant message respecting the result's persist flag, and bump
 * session counters. Used by both the JSON intercept (Step 4) and the
 * pendingTool short-circuits (Steps 2, 2.6).
 */
async function respondWithBookingEnvelope(
  bookingResult: BookAppointmentResult,
  sessionId: any,
  userProfile: any,
  query: string,
  startTime: number,
  toolsUsed: string[],
) {
  const duration = Date.now() - startTime
  const success = bookingResult.success !== false

  if (sessionId && userProfile) {
    await CopilotSessionService.saveAssistantMessage(
      sessionId,
      userProfile.userId,
      bookingResult.message,
      { success, duration, pendingToolFlow: true },
      {
        toolName: bookingResult.toolName,
        cardType: bookingResult.cardType,
        rawData: bookingResult.rawData,
      },
      { persist: bookingResult.persist },
    )
    await CopilotSessionService.bumpSessionCounters(sessionId, {
      firstUserMessage: query,
    })
  }

  return {
    success,
    message: bookingResult.message,
    toolName: bookingResult.toolName,
    cardType: bookingResult.cardType,
    rawData: bookingResult.rawData,
    data: bookingResult,
    metadata: {
      actionCalled: true,
      toolsUsed,
      duration,
      pendingToolFlow: true,
      sessionId: sessionId?.toString(),
    },
  }
}

/**
 * All CopilotKit actions
 */
export const copilotActions = [processQueryAction]
