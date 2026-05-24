/**
 * Copilot Session Ownership Guard
 *
 * Loads the CopilotSession by :sessionId, ensures the requester owns it
 * (matching userId AND orgId), and attaches it to `req.copilotSession`.
 *
 * Soft-deleted sessions are surfaced as 404, not 403, so callers cannot
 * probe whether a session ID exists.
 */

import type { Request, Response, NextFunction } from 'express'
import { CopilotSession } from '@anantai/common'
import { LoggerProvider } from '../../provider'

const logger = LoggerProvider.Instance.logger

export async function requireSessionOwnership(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const sessionId = req.params.sessionId
    const userProfile = req.userProfile
    if (!userProfile) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }

    const session = await CopilotSession.findById(sessionId)
    if (!session || (session as any).isDeleted) {
      res.status(404).json({ error: 'Session not found' })
      return
    }

    const sameUser = String(session.userId) === String(userProfile.userId)
    const sameOrg = String(session.orgId) === String(userProfile.orgId)
    if (!sameUser || !sameOrg) {
      res.status(403).json({ error: 'Forbidden' })
      return
    }

    req.copilotSession = session
    next()
  } catch (err: any) {
    logger.error(`[CopilotSessionOwnership] ${err?.message || err}`)
    res.status(500).json({ error: 'Failed to load session' })
  }
}
