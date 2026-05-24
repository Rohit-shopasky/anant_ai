/**
 * Copilot Session & Conversation Service
 *
 * Manages copilot chat sessions per user and saves
 * user/AI conversations temporarily in the database.
 *
 * - Creates a new session when a user starts chatting (or reuses an active one)
 * - Saves each user message and AI response to the copilot_conversations collection
 * - Sessions expire after a configurable TTL (default: 24 hours)
 */

import mongoose from 'mongoose'
import { CopilotSession } from '@anantai/common'
import { CopilotConversation } from '@anantai/common'
import { LoggerProvider } from '../provider'

const logger = LoggerProvider.Instance.logger

/** Session TTL in milliseconds (24 hours) */
const SESSION_TTL_MS = 24 * 60 * 60 * 1000

/** Map tool names to their frontend card types */
const TOOL_CARD_TYPE_MAP: Record<string, string> = {
  getLeadList: 'LeadList',
  getLeadsReport: 'LeadsReportDownload',
  getLeadFullInfo: 'LeadDetailCard',
  addNewLead: 'AddLeadForm',
  updateLead: 'EditLeadForm',
  editLead: 'EditLeadForm',
  listPatient: 'PatientList',
  getPatientFullInfo: 'PatientDetailCard',
  getPatientReports: 'PatientDetailCard',
  getAppointments: 'AppointmentList',
  bookAppointment: 'AppointmentList',
  getWhatsAppHistory: 'ChatHistory',
  getTasks: 'TaskList',
}

/** Resolve a card type from the tool name */
export function resolveCardType(toolName: string | null | undefined): string | null {
  if (!toolName) return null
  return TOOL_CARD_TYPE_MAP[toolName] || null
}

export class CopilotSessionService {
  /**
   * Get or create an active copilot session for the user.
   * If an active, non-expired session exists, reuse it and update lastActiveAt.
   * Otherwise, create a new session.
   */
  static async getOrCreateSession(userId: string | mongoose.Types.ObjectId, orgId: string | mongoose.Types.ObjectId): Promise<mongoose.Types.ObjectId> {
    try {
      const now = new Date()

      // Try to find an active, non-expired, non-deleted session
      const existingSession = await CopilotSession.findOneAndUpdate(
        {
          userId: new mongoose.Types.ObjectId(String(userId)),
          orgId: new mongoose.Types.ObjectId(String(orgId)),
          isActive: true,
          isDeleted: { $ne: true },
          expiresAt: { $gt: now },
        },
        { lastActiveAt: now },
        { new: true }
      )

      if (existingSession) {
        logger.info(`[CopilotSession] Reusing session ${existingSession._id} for user ${userId}`)
        return existingSession._id
      }

      // Deactivate any old sessions for this user
      await CopilotSession.updateMany(
        { userId: new mongoose.Types.ObjectId(String(userId)), isActive: true },
        { isActive: false }
      )

      // Create a new session
      const newSession = await CopilotSession.create({
        userId: new mongoose.Types.ObjectId(String(userId)),
        orgId: new mongoose.Types.ObjectId(String(orgId)),
        isActive: true,
        title: 'New conversation',
        messageCount: 0,
        isPinned: false,
        isDeleted: false,
        lastMessageAt: now,
        lastActiveAt: now,
        expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
      } as any)

      logger.info(`[CopilotSession] Created new session ${newSession._id} for user ${userId}`)
      return newSession._id
    } catch (error: any) {
      logger.error(`[CopilotSession] Error getting/creating session: ${error.message}`)
      throw error
    }
  }

  /**
   * Save a user message to the conversation history.
   * Pass `persist: false` to skip the DB write (used for raw JSON
   * action payloads — caller should pass a human-readable summary
   * via saveUserMessage with persist:true instead).
   */
  static async saveUserMessage(
    sessionId: mongoose.Types.ObjectId,
    userId: string | mongoose.Types.ObjectId,
    message: string,
    metadata?: Record<string, any>,
    options: { persist?: boolean } = {},
  ) {
    if (options.persist === false) return
    try {
      await CopilotConversation.create({
        sessionId,
        userId: new mongoose.Types.ObjectId(String(userId)),
        role: 'user',
        message,
        metadata,
      })

      // Append brief summary to session
      const brief = message.length > 80 ? message.substring(0, 80) + '...' : message
      await this.appendToSummary(sessionId, `USER: ${brief}`)

      logger.info(`[CopilotSession] Saved user message for session ${sessionId}`)
    } catch (error: any) {
      logger.error(`[CopilotSession] Error saving user message: ${error.message}`)
    }
  }

  /**
   * Save an AI/assistant response to the conversation history.
   * Pass `persist: false` to skip the DB write — used for interactive
   * prompts (forms, identifier cards, re-prompts) that shouldn't survive
   * a page refresh.
   */
  static async saveAssistantMessage(
    sessionId: mongoose.Types.ObjectId,
    userId: string | mongoose.Types.ObjectId,
    message: string,
    metadata?: Record<string, any>,
    cardInfo?: { toolName?: string | null; cardType?: string | null; rawData?: any },
    options: { persist?: boolean } = {},
  ) {
    if (options.persist === false) return
    try {
      await CopilotConversation.create({
        sessionId,
        userId: new mongoose.Types.ObjectId(String(userId)),
        role: 'assistant',
        message,
        toolName: cardInfo?.toolName || null,
        cardType: cardInfo?.cardType || null,
        rawData: cardInfo?.rawData || null,
        metadata,
      } as any)

      // Append brief summary to session
      const brief = message.length > 80 ? message.substring(0, 80) + '...' : message
      await this.appendToSummary(sessionId, `AI: ${brief}`)

      logger.info(`[CopilotSession] Saved assistant message for session ${sessionId}`)
    } catch (error: any) {
      logger.error(`[CopilotSession] Error saving assistant message: ${error.message}`)
    }
  }

  /**
   * Get conversation history for a session (for context loading).
   */
  static async getConversationHistory(sessionId: mongoose.Types.ObjectId, limit = 20) {
    try {
      const messages = await CopilotConversation.find({ sessionId })
        .sort({ createdAt: 1 })
        .limit(limit)
        .select('role message createdAt')
        .lean()

      return messages.map((msg: any) => ({
        role: msg.role,
        content: msg.message,
        timestamp: msg.createdAt,
      }))
    } catch (error: any) {
      logger.error(`[CopilotSession] Error fetching conversation history: ${error.message}`)
      return []
    }
  }

  /**
   * Append a brief turn to the session's conversationSummary.
   * Format: "USER: show me leads, AI: Found 4 leads, USER: okay"
   */
  private static async appendToSummary(sessionId: mongoose.Types.ObjectId, entry: string) {
    try {
      const session = await CopilotSession.findById(sessionId)
      if (!session) return
      const current = session.conversationSummary || ''
      session.conversationSummary = current ? `${current}, ${entry}` : entry
      await session.save()
    } catch (error: any) {
      logger.error(`[CopilotSession] Error appending to summary: ${error.message}`)
    }
  }

  /**
   * Get the conversation summary string for a session.
   */
  static async getConversationSummary(sessionId: mongoose.Types.ObjectId): Promise<string> {
    try {
      const session = await CopilotSession.findById(sessionId).select('conversationSummary').lean()
      return (session as any)?.conversationSummary || ''
    } catch (error: any) {
      logger.error(`[CopilotSession] Error fetching summary: ${error.message}`)
      return ''
    }
  }

  /**
   * After a chat turn, bump session metadata: increment messageCount,
   * update lastMessageAt, and — for the very first user message — derive
   * the session title from it (truncated to 60 chars). Safe to call even
   * if the session doc has no `title`/`messageCount` (older rows).
   */
  static async bumpSessionCounters(
    sessionId: mongoose.Types.ObjectId,
    opts: { firstUserMessage?: string; addedMessages?: number } = {},
  ) {
    try {
      const addedMessages = opts.addedMessages ?? 2
      const session = await CopilotSession.findById(sessionId)
      if (!session) return

      const now = new Date()
      const isFirstTurn = ((session as any).messageCount || 0) === 0
      ;(session as any).messageCount = ((session as any).messageCount || 0) + addedMessages
      ;(session as any).lastMessageAt = now
      session.lastActiveAt = now

      if (
        isFirstTurn &&
        opts.firstUserMessage &&
        (!(session as any).title || (session as any).title === 'New conversation')
      ) {
        const raw = opts.firstUserMessage.trim()
        ;(session as any).title = raw.length > 60 ? raw.slice(0, 60).trim() + '…' : raw
      }

      await session.save()
    } catch (error: any) {
      logger.error(`[CopilotSession] bumpSessionCounters: ${error.message}`)
    }
  }

  /**
   * Mark the session as awaiting a follow-up reply for a specific tool.
   * The next user message will be routed straight back to that tool
   * (bypassing the LLM's intent classification) — used for short
   * multi-turn flows like "edit lead" → "<phone number>".
   */
  static async setPendingTool(
    sessionId: mongoose.Types.ObjectId,
    toolName: string,
    pendingToolContext: any = null,
  ) {
    try {
      await CopilotSession.updateOne(
        { _id: sessionId },
        { $set: { pendingTool: toolName, pendingToolContext } },
      )
      logger.info(`[CopilotSession] Set pendingTool="${toolName}" on session ${sessionId}`)
    } catch (error: any) {
      logger.error(`[CopilotSession] Error setting pendingTool: ${error.message}`)
    }
  }

  /**
   * Clear any pending multi-turn tool state for the session.
   */
  static async clearPendingTool(sessionId: mongoose.Types.ObjectId) {
    try {
      await CopilotSession.updateOne(
        { _id: sessionId },
        { $set: { pendingTool: null, pendingToolContext: null } },
      )
      logger.info(`[CopilotSession] Cleared pendingTool on session ${sessionId}`)
    } catch (error: any) {
      logger.error(`[CopilotSession] Error clearing pendingTool: ${error.message}`)
    }
  }

  /**
   * Get the pending tool name (and any context payload) for a session.
   */
  static async getPendingTool(
    sessionId: mongoose.Types.ObjectId,
  ): Promise<{ toolName: string | null; context: any }> {
    try {
      const session = await CopilotSession.findById(sessionId)
        .select('pendingTool pendingToolContext')
        .lean() as any
      return {
        toolName: session?.pendingTool ?? null,
        context: session?.pendingToolContext ?? null,
      }
    } catch (error: any) {
      logger.error(`[CopilotSession] Error fetching pendingTool: ${error.message}`)
      return { toolName: null, context: null }
    }
  }

  /**
   * End a copilot session (mark as inactive).
   */
  static async endSession(sessionId: mongoose.Types.ObjectId) {
    try {
      await CopilotSession.findByIdAndUpdate(sessionId, { isActive: false })
      logger.info(`[CopilotSession] Ended session ${sessionId}`)
    } catch (error: any) {
      logger.error(`[CopilotSession] Error ending session: ${error.message}`)
    }
  }
}
