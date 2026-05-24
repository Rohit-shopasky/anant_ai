/**
 * ObjectId path-param validator.
 * Returns 400 if the named req.params field isn't a valid Mongo ObjectId.
 */

import mongoose from 'mongoose'
import type { Request, Response, NextFunction } from 'express'

export function validateObjectId(paramName: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const value = req.params[paramName]
    if (!value || !mongoose.isValidObjectId(value)) {
      res.status(400).json({ error: `Invalid ${paramName}` })
      return
    }
    next()
  }
}
