/**
 * CopilotKit Runtime Setup
 *
 * Configures the CopilotKit runtime with a native-Gemini LangChain adapter
 * and registers the processQuery action.
 *
 * Uses AsyncLocalStorage for per-request user context (safe for concurrent requests).
 * This module is imported by index.ts to mount the /api/copilot endpoint.
 */

import {
  CopilotRuntime,
  LangChainAdapter,
  copilotRuntimeNodeExpressEndpoint,
} from '@copilotkit/runtime'
import express from 'express'
import mongoose from 'mongoose'
import { AsyncLocalStorage } from 'async_hooks'
import { copilotActions } from './actions'
import { getLLMForOrg } from './agents/universal.agent'
import { CopilotSessionService, resolveCardType } from './session.service'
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
import { envConfig } from '../config'
import { LoggerProvider } from '../provider'
import { UserProfile } from '../typings'
import { extractCredentials } from '../utils'
import { JWTService } from '../service'
import { copilotSessionAuth } from './middleware/sessionAuth'
import { validateObjectId } from './middleware/validateObjectId'
import { requireSessionOwnership } from './middleware/sessionOwnership'
import { copilotMessageLimiter, copilotSessionLimiter } from './middleware/rateLimit'
import {
  createSession,
  listSessions,
  getSessionMessages,
  renameSession,
  togglePin,
  deleteSession,
} from './controllers/session.controller'
import type { Express, Request, Response, NextFunction } from 'express'

const logger = LoggerProvider.Instance.logger

/** Per-request user context storage (now includes sessionId) */
const copilotContextStore = new AsyncLocalStorage<{
  userProfile: UserProfile
  sessionId: mongoose.Types.ObjectId
}>()

/** Get the current request's user profile from async context */
export function getCopilotUserProfile(): UserProfile | null {
  return copilotContextStore.getStore()?.userProfile || null
}

/** Get the current request's copilot session ID from async context */
export function getCopilotSessionId(): mongoose.Types.ObjectId | null {
  return copilotContextStore.getStore()?.sessionId || null
}

/**
 * Build the booking response envelope and write it to the HTTP response,
 * saving the assistant message with the result's persist flag honoured.
 * Used by /api/copilot/test for both the JSON intercept (Step 4) and
 * the bookAppointment / bookAppointmentConfirm pendingTool short-circuits.
 */
async function respondAndSendBooking(
  res: Response,
  bookingResult: BookAppointmentResult,
  sessionId: mongoose.Types.ObjectId,
  userProfile: UserProfile,
  query: string,
) {
  const success = bookingResult.success !== false

  await CopilotSessionService.saveAssistantMessage(
    sessionId,
    userProfile.userId,
    bookingResult.message,
    { success, pendingToolFlow: true },
    {
      toolName: bookingResult.toolName,
      cardType: bookingResult.cardType,
      rawData: bookingResult.rawData,
    },
    { persist: bookingResult.persist },
  )
  await CopilotSessionService.bumpSessionCounters(sessionId, { firstUserMessage: query })

  res.json({
    success,
    message: bookingResult.message,
    toolName: bookingResult.toolName,
    cardType: bookingResult.cardType,
    rawData: bookingResult.rawData,
    metadata: {
      toolsUsed: ['bookAppointment'],
      pendingToolFlow: true,
      timestamp: new Date().toISOString(),
    },
    sessionId,
  })
}

/**
 * Authenticate a request using the same JWT strategy as MCP.
 * Uses BOT_TOKEN_NETWORK secret for agent/copilot tokens.
 */
async function authenticateRequest(req: Request): Promise<UserProfile> {
  const token = extractCredentials(req)
  const userProfile = JWTService.Instance.verifyToken(token, envConfig.NETWORK_WEBHOOK_SECRET) as UserProfile
  return userProfile
}

/**
 * Initialize and mount the CopilotKit runtime on the Express app.
 */
export function mountCopilotRuntime(app: Express) {
  if (!envConfig.OPENAI_API_KEY) {
    logger.warn('[Copilot] OPENAI_API_KEY not set, skipping CopilotKit runtime initialization')
    return
  }

  logger.info('[Copilot] Initializing CopilotKit runtime...')

  // Native Gemini via LangChain. The OpenAI-compat layer drops tool-calls
  // for Gemini models, which made the assistant turn arrive empty whenever
  // the LLM tried to call processQuery.
  const serviceAdapter = new LangChainAdapter({
    chainFn: async ({ messages, tools }) => {
      const userProfile = getCopilotUserProfile()
      if (!userProfile) {
        throw new Error('No user profile in copilot context')
      }
      const llm = await getLLMForOrg(userProfile.orgId)
      return llm.bindTools(tools).stream(messages)
    },
  })

  // Wrap actions to inject user context from AsyncLocalStorage
  const contextualActions = copilotActions.map(action => ({
    ...action,
    handler: async (params: any) => {
      const userProfile = getCopilotUserProfile()
      return action.handler(params, userProfile ? { userProfile } : undefined)
    },
  }))

  const runtime = new CopilotRuntime({
    actions: contextualActions,
  } as any)

  // Auth middleware for /api/copilot — authenticates and creates/retrieves copilot session
  const copilotAuthMiddleware = async (req: Request, res: Response, next: NextFunction) => {
    try {
      const userProfile = await authenticateRequest(req)

      // Get or create a copilot session for this user
      const sessionId = await CopilotSessionService.getOrCreateSession(
        userProfile.userId,
        userProfile.orgId,
      )

      // Run the rest of the request inside the AsyncLocalStorage context
      copilotContextStore.run({ userProfile, sessionId }, () => {
        next()
      })
    } catch (err: any) {
      const errMsg = err?.message || String(err)
      logger.error(`[Copilot] Auth error: ${errMsg}`, err)
      res.status(401).json({ error: 'Authentication failed', details: errMsg })
    }
  }

  // ─── Body size cap (20 KB) shared by /test and /sessions ───
  // Reject oversized bodies up front based on Content-Length so the
  // rest of the pipeline doesn't have to deal with multi-MB payloads.
  const COPILOT_MAX_BODY_BYTES = 20 * 1024
  const copilotBodySizeGuardEarly = (req: Request, res: Response, next: NextFunction) => {
    const len = Number(req.headers['content-length'] || 0)
    if (len > COPILOT_MAX_BODY_BYTES) {
      res.status(413).json({ error: 'Payload too large (max 20kb)' })
      return
    }
    next()
  }

  // ─── Get conversation history for a user ────
  // SECURITY: requires a valid bearer token whose userId matches the path,
  // otherwise this is an IDOR — any caller could read any user's chats.
  app.get('/api/copilot/conversations/:userId', async (req: Request, res: Response) => {
    try {
      const userId = req.params.userId as string

      let tokenUser: UserProfile | null = null
      try {
        tokenUser = await authenticateRequest(req)
      } catch (_e) {
        res.status(401).json({ error: 'Authentication required' })
        return
      }
      if (!tokenUser || String(tokenUser.userId) !== String(userId)) {
        res.status(403).json({ error: 'Forbidden' })
        return
      }

      const { CopilotSession: CopilotSessionModel } = await import('@anantai/common')
      const { CopilotConversation: CopilotConversationModel } = await import('@anantai/common')

      const session = await CopilotSessionModel.findOne({
        userId: new mongoose.Types.ObjectId(userId),
        orgId: new mongoose.Types.ObjectId(String(tokenUser.orgId)),
        isActive: true,
        isDeleted: { $ne: true },
      }).sort({ lastActiveAt: -1 }).lean()

      if (!session) {
        res.json({ session: null, conversations: [] })
        return
      }

      const conversations = await CopilotConversationModel.find({
        sessionId: session._id,
      }).sort({ createdAt: 1 }).select('role message toolName cardType rawData createdAt').lean()

      const formatted = conversations.map((c: any) => ({
        role: c.role,
        content: c.message,
        createdAt: c.createdAt,
        toolName: c.toolName || null,
        cardType: c.cardType || null,
        rawData: c.rawData || null,
      }))

      res.json({ session, conversations: formatted })
    } catch (error: any) {
      res.status(500).json({ error: error?.message || String(error) })
    }
  })

  // ─── Test endpoint (bypasses CopilotKit LLM, direct LangGraph access) ────
  // Accepts Bearer token OR userId/orgId in the body
  // Must be registered BEFORE the CopilotKit catch-all middleware
  app.post('/api/copilot/test', copilotBodySizeGuardEarly, copilotMessageLimiter, async (req: Request, res: Response) => {
    const { query, userId, orgId, sessionId: sessionIdFromBody } = req.body || {}

    // ── Input validation ──
    if (typeof query !== 'string' || !query.trim()) {
      res.status(400).json({ error: 'query is required' })
      return
    }
    if (query.length > 4000) {
      res.status(400).json({ error: 'Query too long (max 4000)' })
      return
    }

    try {
      let userProfile: UserProfile

      // Try Bearer token first, fallback to body params
      let token: string | null = null
      try { token = extractCredentials(req) } catch (_) { /* no token */ }

      if (token) {
        userProfile = JWTService.Instance.verifyToken(token, envConfig.NETWORK_WEBHOOK_SECRET) as UserProfile
      } else if (userId && orgId) {
        userProfile = {
          userId,
          orgId,
          roles: ['ADMIN'] as any,
          sessionId: require('uuid').v4(),
          isActive: true,
        } as any
      } else {
        res.status(400).json({ error: 'Provide a Bearer token or userId/orgId in body' })
        return
      }

      logger.info(`[Copilot/Test] User: ${userProfile.userId}, Org: ${userProfile.orgId}`)

      // ── Resolve session: explicit sessionId from body wins, with ownership check ──
      let sessionId: mongoose.Types.ObjectId
      if (sessionIdFromBody !== undefined && sessionIdFromBody !== null && sessionIdFromBody !== '') {
        if (!mongoose.isValidObjectId(sessionIdFromBody)) {
          res.status(400).json({ error: 'Invalid sessionId' })
          return
        }
        const { CopilotSession: CopilotSessionModel } = await import('@anantai/common')
        const sessionDoc = await CopilotSessionModel.findById(sessionIdFromBody)
        if (!sessionDoc || (sessionDoc as any).isDeleted) {
          res.status(404).json({ error: 'Session not found' })
          return
        }
        if (
          String(sessionDoc.userId) !== String(userProfile.userId) ||
          String(sessionDoc.orgId) !== String(userProfile.orgId)
        ) {
          res.status(403).json({ error: 'Forbidden' })
          return
        }
        sessionId = sessionDoc._id
      } else {
        // Backward-compatible: reuse the active session for this user
        sessionId = await CopilotSessionService.getOrCreateSession(
          userProfile.userId,
          userProfile.orgId,
        )
      }

      // Load conversation history and summary for context
      const conversationHistory = await CopilotSessionService.getConversationHistory(sessionId)
      const conversationSummary = await CopilotSessionService.getConversationSummary(sessionId)

      // ── Step 4: JSON action intercept ──
      // The booking form posts a JSON payload back. Catch it before the
      // LLM ever sees it. Persist a readable summary, not the raw blob.
      const bookingActionPayload = tryParseBookingAction(query)
      if (bookingActionPayload) {
        await CopilotSessionService.saveUserMessage(
          sessionId,
          userProfile.userId,
          summarizeBookingPayload(bookingActionPayload),
        )
        const bookingResult = await handleBookingAction(
          bookingActionPayload,
          userProfile,
          sessionId,
        )
        await respondAndSendBooking(res, bookingResult, sessionId, userProfile, query)
        return
      }

      // Save the user message
      await CopilotSessionService.saveUserMessage(sessionId, userProfile.userId, query)

      // Multi-turn flow short-circuit (mirrors actions.ts behaviour)
      let pending = await CopilotSessionService.getPendingTool(sessionId)

      // Fresh-intent guard — drop pending state when the user clearly
      // started a brand-new task instead of continuing the multi-turn
      // flow. Skips bookAppointmentConfirm so the yes/no parser handles
      // ambiguous replies itself.
      if (
        pending.toolName &&
        pending.toolName !== 'bookAppointmentConfirm' &&
        looksLikeFreshIntent(query)
      ) {
        await CopilotSessionService.clearPendingTool(sessionId)
        pending = { toolName: null, context: null }
      }

      if (pending.toolName === 'bookAppointment') {
        const identifier = extractIdentifier(query) ?? query
        const bookingResult = await runBookAppointmentTool(
          { identifier },
          userProfile,
          sessionId,
          pending.context,
        )
        await respondAndSendBooking(res, bookingResult, sessionId, userProfile, query)
        return
      }

      if (pending.toolName === 'bookAppointmentConfirm') {
        const bookingResult = await runBookAppointmentConfirmTool(
          query,
          userProfile,
          sessionId,
          pending.context,
        )
        await respondAndSendBooking(res, bookingResult, sessionId, userProfile, query)
        return
      }

      if (pending.toolName === 'editLead') {
        const persistedSearchBy =
          pending.context?.searchBy === 'leadNumber' || pending.context?.searchBy === 'mobileNumber'
            ? pending.context.searchBy
            : undefined
        const identifier = extractIdentifier(query) ?? query
        const editResult = await runEditLeadTool(
          { identifier, searchBy: persistedSearchBy },
          userProfile,
          sessionId,
        )
        await CopilotSessionService.saveAssistantMessage(
          sessionId,
          userProfile.userId,
          editResult.message,
          { success: true, pendingToolFlow: true },
          {
            toolName: editResult.toolName,
            cardType: editResult.cardType,
            rawData: editResult.rawData,
          },
        )
        await CopilotSessionService.bumpSessionCounters(sessionId, {
          firstUserMessage: query,
        })
        res.json({
          success: true,
          message: editResult.message,
          toolName: editResult.toolName,
          cardType: editResult.cardType,
          rawData: editResult.rawData,
          metadata: {
            toolsUsed: ['editLead'],
            pendingToolFlow: true,
            timestamp: new Date().toISOString(),
          },
          sessionId,
        })
        return
      }

      const { langGraphOrchestrator } = await import('./graph')
      const result = await langGraphOrchestrator.process(query, { userProfile, conversationHistory, conversationSummary, sessionId }) as any

      // Save the AI response with card metadata.
      // editLead returns its own envelope inside the agent result; prefer it.
      const aiMessage = result.message || result.error || 'No response generated'
      let toolName: string | null = result.metadata?.toolsUsed?.[0] || null
      let cardType: string | null = resolveCardType(toolName)
      let rawData: any = result.result?.result || null

      const tools: string[] = result?.metadata?.toolsUsed || []
      if (tools.includes('editLead')) {
        const inner = result?.result?.result
        const candidates: any[] = []
        if (inner?.rawData && Array.isArray(inner.rawData)) candidates.push(...inner.rawData)
        if (inner && inner.toolName === 'editLead') candidates.push(inner)
        for (const c of candidates) {
          if (c && c.toolName === 'editLead' && c.cardType) {
            toolName = c.toolName
            cardType = c.cardType
            rawData = c.rawData
            break
          }
        }
      }

      // bookAppointment can also be kicked off by the LLM — surface its
      // envelope and respect its persist flag.
      let persistAssistant = true
      if (tools.includes('bookAppointment')) {
        const inner = result?.result?.result
        const candidates: any[] = []
        if (inner?.rawData && Array.isArray(inner.rawData)) candidates.push(...inner.rawData)
        if (inner && inner.toolName === 'bookAppointment') candidates.push(inner)
        for (const c of candidates) {
          if (c && c.toolName === 'bookAppointment' && c.cardType) {
            toolName = c.toolName
            cardType = c.cardType
            rawData = c.rawData
            persistAssistant = c.persist !== false
            break
          }
        }
      }

      await CopilotSessionService.saveAssistantMessage(
        sessionId,
        userProfile.userId,
        aiMessage,
        { success: result.success },
        { toolName, cardType, rawData },
        { persist: persistAssistant },
      )

      await CopilotSessionService.bumpSessionCounters(sessionId, {
        firstUserMessage: query,
      })

      res.json({ ...result, toolName, cardType, rawData, sessionId })
    } catch (error: any) {
      const statusCode = error?.httpCode || error?.statusCode || 500
      const errMsg = typeof error?.message === 'string' ? error.message : JSON.stringify(error)
      logger.error(`[Copilot/Test] Error: ${errMsg}`, { error })
      res.status(statusCode).json({ error: errMsg })
    }
  })

  // ─── Conversation list / CRUD routes ───
  // Each route has: body cap → JWT auth → optional rate limiter →
  //                 ObjectId validator → ownership guard → handler.
  // Mounted BEFORE the CopilotKit catch-all so they don't get swallowed.
  const sessionsRouter = express.Router()
  sessionsRouter.use(copilotBodySizeGuardEarly)
  sessionsRouter.use(copilotSessionAuth)

  sessionsRouter.post('/', copilotSessionLimiter, createSession)
  sessionsRouter.get('/:userId', listSessions)
  sessionsRouter.get(
    '/:sessionId/messages',
    validateObjectId('sessionId'),
    requireSessionOwnership,
    getSessionMessages,
  )
  sessionsRouter.patch(
    '/:sessionId',
    copilotSessionLimiter,
    validateObjectId('sessionId'),
    requireSessionOwnership,
    renameSession,
  )
  sessionsRouter.patch(
    '/:sessionId/pin',
    copilotSessionLimiter,
    validateObjectId('sessionId'),
    requireSessionOwnership,
    togglePin,
  )
  sessionsRouter.delete(
    '/:sessionId',
    copilotSessionLimiter,
    validateObjectId('sessionId'),
    requireSessionOwnership,
    deleteSession,
  )

  app.use('/api/copilot/sessions', sessionsRouter)

  // Apply the message rate limiter + body cap to the /test endpoint too.
  // (This is a no-op for the /test handler that's already registered above
  //  — Express runs middleware in registration order — so we wrap it
  //  retroactively with app.use scoped to the exact path.)
  // (rate limiter + body cap are already wired into the /test route definition above)

  // Mount auth middleware for CopilotKit endpoint
  app.use('/api/copilot', copilotAuthMiddleware)

  // Mount CopilotKit endpoint (scoped to /api/copilot so it doesn't intercept other routes)
  const copilotEndpoint = copilotRuntimeNodeExpressEndpoint({
    endpoint: '/',
    runtime,
    serviceAdapter,
  })
  app.use('/api/copilot', copilotEndpoint)

  logger.info('[Copilot] CopilotKit runtime mounted at /api/copilot')
  logger.info('[Copilot] Session CRUD routes mounted at /api/copilot/sessions')
  logger.info('[Copilot] Test endpoint available at POST /api/copilot/test')
}
