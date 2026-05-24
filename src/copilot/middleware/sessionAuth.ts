/**
 * Copilot Session Auth Middleware
 *
 * Verifies the JWT on the request using the same NETWORK_WEBHOOK_SECRET
 * the rest of the copilot endpoints use, then attaches the resolved
 * UserProfile to `req.userProfile` for downstream handlers.
 *
 * Mirrors the inline auth in runtime.ts so the new /sessions endpoints
 * have a single, consistent guard.
 */

import type { Request, Response, NextFunction } from 'express'
import { JWTService } from '../../service'
import { envConfig } from '../../config'
import { extractCredentials } from '../../utils'
import { LoggerProvider } from '../../provider'
import { UserProfile } from '../../typings'

const logger = LoggerProvider.Instance.logger

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      userProfile?: UserProfile
      copilotSession?: any
    }
  }
}

export function copilotSessionAuth(req: Request, res: Response, next: NextFunction) {
  try {
    const token = extractCredentials(req)
    const userProfile = JWTService.Instance.verifyToken(
      token,
      envConfig.NETWORK_WEBHOOK_SECRET,
    ) as UserProfile

    if (!userProfile?.userId || !userProfile?.orgId) {
      res.status(401).json({ error: 'Invalid token payload' })
      return
    }

    req.userProfile = userProfile
    next()
  } catch (err: any) {
    logger.warn(`[CopilotSessionAuth] Auth failed: ${err?.message || err}`)
    res.status(401).json({ error: 'Authentication failed' })
  }
}
