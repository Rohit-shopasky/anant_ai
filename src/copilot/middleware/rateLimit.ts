/**
 * Copilot Rate Limiters
 *
 * Two limiters keyed by userId (falling back to IP) so a single
 * caller can't flood the message endpoint or the session-CRUD endpoints.
 *
 * Numbers chosen per spec:
 *   - 60 messages / minute / user
 *   - 30 session-mutations / minute / user
 */

import rateLimit, { ipKeyGenerator } from 'express-rate-limit'
import type { Request } from 'express'

const userKey = (req: Request) =>
  (req.userProfile?.userId && String(req.userProfile.userId)) || ipKeyGenerator(req.ip!) || 'anon'

export const copilotMessageLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userKey,
  message: { error: 'Too many requests, slow down.' },
})

export const copilotSessionLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userKey,
  message: { error: 'Too many session requests, slow down.' },
})
