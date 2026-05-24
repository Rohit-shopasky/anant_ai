/**
 * One-off backfill for legacy tasks missing `taskNumber`.
 *
 * Tasks created through the SOP / timeline path (before the pre-validate hook
 * was added to the Task model) were persisted without a sequential taskNumber,
 * so the frontend ended up rendering their Mongo _id as the display id.
 *
 * This script:
 *   1. Groups affected tasks by orgId
 *   2. For each org, finds the current max taskNumber already in the collection
 *   3. Assigns sequential numbers to the missing ones (ordered by createdAt
 *      so historical order is preserved)
 *   4. Seeds the Redis counter key so newly-created tasks continue from the
 *      right offset
 *
 * Idempotent: tasks that already have a taskNumber are left untouched, so
 * re-running the script is safe.
 *
 * Run:
 *   npx ts-node src/scripts/backfillTaskNumbers.ts
 */
import mongoose from 'mongoose'
import { Task } from '@anantai/common'
import { MongoConnectionManager } from '../database/mongo/connection/mongoConnection'
import { RedisService } from '../service/redis.service'
import { LoggerProvider } from '../provider/logger.provider'

const loggerProvider = LoggerProvider.Instance

async function backfillTaskNumbers(): Promise<void> {
  await MongoConnectionManager.getInstance().connect()
  loggerProvider.logger.info('[backfillTaskNumbers] connected to MongoDB')

  // Distinct orgIds that have at least one task missing taskNumber
  const orgIds: mongoose.Types.ObjectId[] = await Task.distinct('orgId', {
    $or: [{ taskNumber: { $exists: false } }, { taskNumber: null }],
  })

  loggerProvider.logger.info(`[backfillTaskNumbers] ${orgIds.length} org(s) have tasks missing taskNumber`)

  let totalUpdated = 0

  for (const orgId of orgIds) {
    // Find current max taskNumber already assigned in this org
    const lastTask = await Task.findOne({ orgId, taskNumber: { $gt: 0 } })
      .sort({ taskNumber: -1 })
      .select({ taskNumber: 1 })
      .lean()

    let nextNumber = ((lastTask as any)?.taskNumber || 0) + 1

    // Fetch tasks missing a number, oldest first, so chronological order wins
    const tasksToFix = await Task.find({
      orgId,
      $or: [{ taskNumber: { $exists: false } }, { taskNumber: null }],
    })
      .sort({ createdAt: 1 })
      .select({ _id: 1 })
      .lean()

    loggerProvider.logger.info(
      `[backfillTaskNumbers] org=${orgId} fixing=${tasksToFix.length} startingAt=${nextNumber}`,
    )

    // One update per task — avoids a single bulk op racing with in-flight inserts
    for (const t of tasksToFix) {
      await Task.updateOne({ _id: t._id }, { $set: { taskNumber: nextNumber } })
      nextNumber++
      totalUpdated++
    }

    // Seed the Redis counter so subsequent inserts don't collide
    try {
      const redis: any = RedisService.Instance
      const key = `seq:${orgId}:task`
      await redis.set?.(key, String(nextNumber - 1))
      loggerProvider.logger.info(`[backfillTaskNumbers] seeded ${key}=${nextNumber - 1}`)
    } catch (err: any) {
      loggerProvider.logger.warn(
        `[backfillTaskNumbers] could not seed Redis counter for org=${orgId}: ${err.message}`,
      )
    }
  }

  loggerProvider.logger.info(`[backfillTaskNumbers] done — updated ${totalUpdated} task(s)`)
}

backfillTaskNumbers()
  .then(async () => {
    await mongoose.disconnect()
    process.exit(0)
  })
  .catch(async (err) => {
    loggerProvider.logger.error('[backfillTaskNumbers] failed', { error: err.message, stack: err.stack })
    await mongoose.disconnect().catch(() => {})
    process.exit(1)
  })
