/**
 * One-off backfill: copy SOPEvent.moduleSectionKeys onto every Task generated from that event.
 *
 * Why this script exists:
 *   - Module/section attach was added to SOPEvents AFTER many patients were already registered.
 *   - The SOP generator now copies `event.moduleSectionKeys` onto each task at creation time
 *     (see service/patientTimeline.service.ts), so NEW patients are fine.
 *   - Existing tasks created earlier carry an empty `moduleSectionKeys` array — they don't appear
 *     in any IVF stage tab even though their parent event has been attached.
 *
 * What it does:
 *   1. For every SOPTaskTemplate, find its parent SOPEvent (via sopEventId) and grab
 *      `event.moduleSectionKeys`.
 *   2. For every Task that points at that template (via sopTaskTemplateId), if its
 *      `moduleSectionKeys` is empty/missing, set it to the event's array.
 *   3. Tasks that already have non-empty `moduleSectionKeys` are left untouched (idempotent).
 *
 * Usage:
 *   npx ts-node src/scripts/backfillTaskModuleSection.ts
 *   # or, if the project uses tsx:
 *   npx tsx src/scripts/backfillTaskModuleSection.ts
 *
 * Safe to re-run.
 */
import mongoose from 'mongoose'
import { Task, SOPEvent, SOPTaskTemplate } from '@anantai/common'
import { MongoConnectionManager } from '../database/mongo/connection/mongoConnection'
import { LoggerProvider } from '../provider/logger.provider'

const loggerProvider = LoggerProvider.Instance

async function backfillTaskModuleSection(): Promise<void> {
  await MongoConnectionManager.getInstance().connect()
  loggerProvider.logger.info('[backfillTaskModuleSection] connected to MongoDB')

  // Pull every event that has at least one entry in moduleSectionKeys. Anything else has nothing to
  // copy — skip them so we don't wipe out manually-set task values with an empty array.
  const events = await SOPEvent.find(
    {
      moduleSectionKeys: { $exists: true, $ne: [] },
      isDelete: { $ne: true },
    },
    { _id: 1, moduleSectionKeys: 1, title: 1 },
  ).lean()

  loggerProvider.logger.info(
    `[backfillTaskModuleSection] ${events.length} event(s) carry moduleSectionKeys`,
  )

  let totalUpdated = 0
  let totalScanned = 0
  let totalAlreadyTagged = 0

  for (const ev of events) {
    const eventId = ev._id
    // Templates that live under this event — every task we want to update points at one of these
    // via Task.sopTaskTemplateId.
    const templates = await SOPTaskTemplate.find(
      { sopEventId: eventId, isDelete: { $ne: true } },
      { _id: 1 },
    ).lean()

    if (templates.length === 0) continue
    const templateIds = templates.map(t => t._id)

    // Only update tasks that don't already carry a non-empty array — preserves any per-task
    // override that may have been set manually.
    const filter = {
      sopTaskTemplateId: { $in: templateIds },
      $or: [
        { moduleSectionKeys: { $exists: false } },
        { moduleSectionKeys: null },
        { moduleSectionKeys: { $size: 0 } },
      ],
    }

    const matched = await Task.countDocuments(filter)
    totalScanned += matched

    if (matched === 0) {
      // Count tasks that already have the right array — useful for the final summary line.
      const taggedCount = await Task.countDocuments({
        sopTaskTemplateId: { $in: templateIds },
        moduleSectionKeys: { $exists: true, $ne: [] },
      })
      totalAlreadyTagged += taggedCount
      continue
    }

    const result = await Task.updateMany(filter, {
      $set: { moduleSectionKeys: ev.moduleSectionKeys },
    })

    totalUpdated += result.modifiedCount ?? 0

    loggerProvider.logger.info(
      `[backfillTaskModuleSection] event "${ev.title}" → ${result.modifiedCount} task(s) tagged`,
      {
        eventId: String(eventId),
        keys: ev.moduleSectionKeys,
        templates: templateIds.length,
      },
    )
  }

  loggerProvider.logger.info(
    `[backfillTaskModuleSection] done — scanned ${totalScanned}, updated ${totalUpdated}, already-tagged ${totalAlreadyTagged}`,
  )
}

backfillTaskModuleSection()
  .then(async () => {
    await mongoose.disconnect()
    process.exit(0)
  })
  .catch(async err => {
    loggerProvider.logger.error('[backfillTaskModuleSection] failed', {
      error: err.message,
      stack: err.stack,
    })
    await mongoose.disconnect()
    process.exit(1)
  })
