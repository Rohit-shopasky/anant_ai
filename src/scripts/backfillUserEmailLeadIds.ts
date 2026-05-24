/**
 * One-off backfill: populate `leadIds` array from existing single `leadId`.
 *
 * After adding multi-lead support (leadIds[]), existing UserEmail documents
 * only have the single `leadId` field. This script copies `leadId` into
 * `leadIds: [leadId]` so all records are consistent.
 *
 * Idempotent: skips documents that already have a non-empty leadIds array.
 *
 * Run:
 *   npx ts-node src/scripts/backfillUserEmailLeadIds.ts
 */
import mongoose from 'mongoose'
import { UserEmail } from '@anantai/common'
import { MongoConnectionManager } from '../database/mongo/connection/mongoConnection'
import { LoggerProvider } from '../provider/logger.provider'

const loggerProvider = LoggerProvider.Instance

async function backfillUserEmailLeadIds(): Promise<void> {
  await MongoConnectionManager.getInstance().connect()
  loggerProvider.logger.info('[backfillUserEmailLeadIds] connected to MongoDB')

  // Find all UserEmails that have leadId but leadIds is empty or missing
  const result = await UserEmail.updateMany(
    {
      leadId: { $exists: true, $ne: null },
      $or: [
        { leadIds: { $exists: false } },
        { leadIds: { $size: 0 } },
      ],
    } as any,
    [
      { $set: { leadIds: ['$leadId'] } },
    ],
  ).exec()

  loggerProvider.logger.info(
    `[backfillUserEmailLeadIds] done — updated ${result.modifiedCount} document(s), matched ${result.matchedCount}`,
  )
}

backfillUserEmailLeadIds()
  .then(async () => {
    await mongoose.disconnect()
    process.exit(0)
  })
  .catch(async (err) => {
    loggerProvider.logger.error('[backfillUserEmailLeadIds] failed', { error: err.message, stack: err.stack })
    await mongoose.disconnect().catch(() => {})
    process.exit(1)
  })
