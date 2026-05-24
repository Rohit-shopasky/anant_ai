/**
 * Copilot Session Controllers
 *
 * Six handlers powering the conversation list / CRUD UI:
 *   POST   /api/copilot/sessions                    createSession
 *   GET    /api/copilot/sessions/:userId            listSessions
 *   GET    /api/copilot/sessions/:sessionId/messages  getSessionMessages
 *   PATCH  /api/copilot/sessions/:sessionId         renameSession
 *   PATCH  /api/copilot/sessions/:sessionId/pin     togglePin
 *   DELETE /api/copilot/sessions/:sessionId         deleteSession
 *
 * All handlers expect the session-auth middleware to have populated
 * req.userProfile, and the ownership middleware to have populated
 * req.copilotSession on the per-:sessionId routes.
 */

import type { Request, Response, NextFunction } from 'express'
import mongoose from 'mongoose'
import { CopilotSession, CopilotConversation } from '@anantai/common'
import { LoggerProvider } from '../../provider'

const logger = LoggerProvider.Instance.logger

const SESSION_TTL_MS = 24 * 60 * 60 * 1000
const EMPTY_SESSION_REUSE_THRESHOLD = 3
const TITLE_MAX = 100

// ─────────────────────────────────────────────────────────────────
// POST /sessions
// ─────────────────────────────────────────────────────────────────
export async function createSession(req: Request, res: Response, next: NextFunction) {
  try {
    const userProfile = req.userProfile!
    const userObjId = new mongoose.Types.ObjectId(String(userProfile.userId))
    const orgObjId = new mongoose.Types.ObjectId(String(userProfile.orgId))

    // Anti-spam: if the user already has N empty sessions, hand them
    // back the most recent one instead of stacking up more.
    const emptyCount = await CopilotSession.countDocuments({
      userId: userObjId,
      orgId: orgObjId,
      isDeleted: false,
      messageCount: 0,
    })

    if (emptyCount >= EMPTY_SESSION_REUSE_THRESHOLD) {
      const existing = await CopilotSession.findOne({
        userId: userObjId,
        orgId: orgObjId,
        isDeleted: false,
        messageCount: 0,
      }).sort({ createdAt: -1 })

      if (existing) {
        res.json({ sessionId: existing._id, session: existing, reused: true })
        return
      }
    }

    const now = new Date()
    const session = await CopilotSession.create({
      userId: userObjId,
      orgId: orgObjId,
      isActive: true,
      title: 'New conversation',
      messageCount: 0,
      isPinned: false,
      isDeleted: false,
      lastMessageAt: now,
      lastActiveAt: now,
      expiresAt: new Date(now.getTime() + SESSION_TTL_MS),
    } as any)

    res.json({ sessionId: session._id, session })
  } catch (err: any) {
    logger.error(`[CopilotSession] createSession: ${err?.message || err}`)
    next(err)
  }
}

// ─────────────────────────────────────────────────────────────────
// GET /sessions/:userId
// ─────────────────────────────────────────────────────────────────
export async function listSessions(req: Request, res: Response, next: NextFunction) {
  try {
    const userProfile = req.userProfile!
    if (req.params.userId !== String(userProfile.userId)) {
      res.status(403).json({ error: 'Forbidden' })
      return
    }

    const userObjId = new mongoose.Types.ObjectId(String(userProfile.userId))
    const orgObjId = new mongoose.Types.ObjectId(String(userProfile.orgId))

    const sessions = await CopilotSession.find({
      userId: userObjId,
      orgId: orgObjId,
      isDeleted: false,
      messageCount: { $gt: 0 },
    })
      .sort({ isPinned: -1, pinnedAt: -1, lastMessageAt: -1 })
      .lean()

    if (!sessions.length) {
      res.json({ sessions: [] })
      return
    }

    // Batch: latest assistant message per session for the sidebar preview
    const ids = sessions.map((s: any) => s._id)
    const previews = await CopilotConversation.aggregate([
      { $match: { sessionId: { $in: ids }, role: 'assistant' } },
      { $sort: { createdAt: -1 } },
      { $group: { _id: '$sessionId', message: { $first: '$message' } } },
    ])
    const previewMap: Record<string, string> = {}
    for (const p of previews as any[]) {
      previewMap[String(p._id)] = p.message || ''
    }

    res.json({
      sessions: sessions.map((s: any) => ({
        id: s._id,
        title: s.title || 'New conversation',
        preview: (previewMap[String(s._id)] || '').slice(0, 80),
        isPinned: !!s.isPinned,
        pinnedAt: s.pinnedAt || null,
        messageCount: s.messageCount || 0,
        lastMessageAt: s.lastMessageAt,
        createdAt: s.createdAt,
      })),
    })
  } catch (err: any) {
    logger.error(`[CopilotSession] listSessions: ${err?.message || err}`)
    next(err)
  }
}

// ─────────────────────────────────────────────────────────────────
// GET /sessions/:sessionId/messages
// ─────────────────────────────────────────────────────────────────
export async function getSessionMessages(req: Request, res: Response, next: NextFunction) {
  try {
    const session = req.copilotSession!
    const messages = await CopilotConversation.find({ sessionId: session._id })
      .sort({ createdAt: 1 })
      .lean()

    res.json({
      session: {
        _id: session._id,
        title: session.title || 'New conversation',
        isPinned: !!session.isPinned,
        messageCount: session.messageCount || 0,
        lastMessageAt: session.lastMessageAt,
        createdAt: session.createdAt,
      },
      messages: messages.map((m: any) => ({
        role: m.role,
        content: m.message,
        toolName: m.toolName || null,
        cardType: m.cardType || null,
        rawData: m.rawData || null,
        createdAt: m.createdAt,
      })),
    })
  } catch (err: any) {
    logger.error(`[CopilotSession] getSessionMessages: ${err?.message || err}`)
    next(err)
  }
}

// ─────────────────────────────────────────────────────────────────
// PATCH /sessions/:sessionId   { title }
// ─────────────────────────────────────────────────────────────────
export async function renameSession(req: Request, res: Response, next: NextFunction) {
  try {
    const { title } = req.body || {}
    if (typeof title !== 'string') {
      res.status(400).json({ error: 'Title must be a string' })
      return
    }
    const trimmed = title.trim()
    if (!trimmed) {
      res.status(400).json({ error: 'Title required' })
      return
    }
    if (trimmed.length > TITLE_MAX) {
      res.status(400).json({ error: `Title too long (max ${TITLE_MAX})` })
      return
    }

    const session = req.copilotSession!
    session.title = trimmed
    await session.save()
    res.json({ success: true, session })
  } catch (err: any) {
    logger.error(`[CopilotSession] renameSession: ${err?.message || err}`)
    next(err)
  }
}

// ─────────────────────────────────────────────────────────────────
// PATCH /sessions/:sessionId/pin   { isPinned }
// ─────────────────────────────────────────────────────────────────
export async function togglePin(req: Request, res: Response, next: NextFunction) {
  try {
    const { isPinned } = req.body || {}
    if (typeof isPinned !== 'boolean') {
      res.status(400).json({ error: 'isPinned must be boolean' })
      return
    }

    const session = req.copilotSession!
    session.isPinned = isPinned
    session.pinnedAt = isPinned ? new Date() : null
    await session.save()
    res.json({ success: true, session })
  } catch (err: any) {
    logger.error(`[CopilotSession] togglePin: ${err?.message || err}`)
    next(err)
  }
}

// ─────────────────────────────────────────────────────────────────
// DELETE /sessions/:sessionId
// ─────────────────────────────────────────────────────────────────
export async function deleteSession(req: Request, res: Response, next: NextFunction) {
  try {
    const session = req.copilotSession!

    // Idempotent: deleting an already-deleted session is a no-op success.
    if (session.isDeleted) {
      res.json({ success: true })
      return
    }

    session.isDeleted = true
    session.deletedAt = new Date()
    session.isActive = false
    await session.save()
    res.json({ success: true })
  } catch (err: any) {
    logger.error(`[CopilotSession] deleteSession: ${err?.message || err}`)
    next(err)
  }
}
