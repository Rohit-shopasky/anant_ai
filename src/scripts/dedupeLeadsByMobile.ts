/**
 * One-off dedupe: merge duplicate active leads sharing (orgId, mobileNumber).
 *
 * Background:
 *   `createLeadFromEmail` races when two UserEmails for the same phone are
 *   processed concurrently — both upserts take the insert branch because no
 *   unique index existed on (orgId, mobileNumber). The fix adds a partial
 *   unique index, but that index cannot build while duplicates remain.
 *
 * Strategy per duplicate group (same orgId + mobileNumber, isDelete=false):
 *   1. Pick a keeper: oldest `createdAt` (ties: lowest `_id`).
 *   2. Re-parent downstream references from losers → keeper:
 *        Activity, Appointment, CallActivity, FollowUp, LeadActivity,
 *        LeadSocial, Medicine, PatientVisit, Reminder, Task, UserEmail
 *   3. UserEmail.leadIds: replace loser id with keeper id (dedupe the array).
 *   4. Soft-delete losers (isDelete=true, updatedAt=now).
 *
 * Dry-run by default. Pass `--apply` to write changes.
 *
 * Run:
 *   npx ts-node src/scripts/dedupeLeadsByMobile.ts           # dry-run
 *   npx ts-node src/scripts/dedupeLeadsByMobile.ts --apply   # write
 */
import mongoose, { Types } from 'mongoose'
import {
  Lead,
  Activity,
  Appointment,
  CallActivity,
  FollowUp,
  LeadActivity,
  LeadSocial,
  Medicine,
  PatientVisit,
  Reminder,
  Task,
  UserEmail,
} from '@anantai/common'
import { MongoConnectionManager } from '../database/mongo/connection/mongoConnection'
import { LoggerProvider } from '../provider/logger.provider'

const loggerProvider = LoggerProvider.Instance
const APPLY = process.argv.includes('--apply')

const LEAD_REF_COLLECTIONS: Array<{ name: string; model: any }> = [
  { name: 'Activity', model: Activity },
  { name: 'Appointment', model: Appointment },
  { name: 'CallActivity', model: CallActivity },
  { name: 'FollowUp', model: FollowUp },
  { name: 'LeadActivity', model: LeadActivity },
  { name: 'LeadSocial', model: LeadSocial },
  { name: 'Medicine', model: Medicine },
  { name: 'PatientVisit', model: PatientVisit },
  { name: 'Reminder', model: Reminder },
  { name: 'Task', model: Task },
]

async function dedupeLeadsByMobile(): Promise<void> {
  await MongoConnectionManager.getInstance().connect()
  loggerProvider.logger.info(`[dedupeLeadsByMobile] connected (mode=${APPLY ? 'APPLY' : 'DRY-RUN'})`)

  const groups: Array<{ _id: { orgId: Types.ObjectId; mobileNumber: string }; leadIds: Types.ObjectId[]; count: number }> =
    await Lead.aggregate([
      { $match: { isDelete: false, mobileNumber: { $type: 'string', $gt: '' } } },
      { $sort: { createdAt: 1, _id: 1 } },
      {
        $group: {
          _id: { orgId: '$orgId', mobileNumber: '$mobileNumber' },
          leadIds: { $push: '$_id' },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
    ]).exec()

  loggerProvider.logger.info(`[dedupeLeadsByMobile] found ${groups.length} duplicate group(s)`)

  let totalLosers = 0
  let totalReparented = 0

  for (const group of groups) {
    const [keeperId, ...loserIds] = group.leadIds
    totalLosers += loserIds.length

    loggerProvider.logger.info('[dedupeLeadsByMobile] group', {
      orgId: group._id.orgId.toString(),
      mobileNumber: group._id.mobileNumber,
      keeper: keeperId.toString(),
      losers: loserIds.map(id => id.toString()),
    })

    for (const loserId of loserIds) {
      for (const { name, model } of LEAD_REF_COLLECTIONS) {
        if (APPLY) {
          const res = await model.updateMany({ leadId: loserId }, { $set: { leadId: keeperId } }).exec()
          if (res.modifiedCount > 0) {
            totalReparented += res.modifiedCount
            loggerProvider.logger.info(`[dedupeLeadsByMobile]   reparented ${name}`, {
              from: loserId.toString(),
              to: keeperId.toString(),
              count: res.modifiedCount,
            })
          }
        } else {
          const count = await model.countDocuments({ leadId: loserId }).exec()
          if (count > 0) {
            loggerProvider.logger.info(`[dedupeLeadsByMobile]   would reparent ${name}`, {
              from: loserId.toString(),
              to: keeperId.toString(),
              count,
            })
            totalReparented += count
          }
        }
      }

      // UserEmail has both `leadId` (single) and `leadIds` (array) — handle both.
      if (APPLY) {
        await UserEmail.updateMany({ leadId: loserId } as any, { $set: { leadId: keeperId } }).exec()
        // Swap loser for keeper inside leadIds arrays, then dedupe via aggregation pipeline update.
        await UserEmail.updateMany(
          { leadIds: loserId } as any,
          [
            {
              $set: {
                leadIds: {
                  $setUnion: [
                    {
                      $map: {
                        input: '$leadIds',
                        as: 'id',
                        in: { $cond: [{ $eq: ['$$id', loserId] }, keeperId, '$$id'] },
                      },
                    },
                    [],
                  ],
                },
              },
            },
          ],
        ).exec()
      } else {
        const singleCount = await UserEmail.countDocuments({ leadId: loserId } as any).exec()
        const arrayCount = await UserEmail.countDocuments({ leadIds: loserId } as any).exec()
        if (singleCount + arrayCount > 0) {
          loggerProvider.logger.info('[dedupeLeadsByMobile]   would reparent UserEmail', {
            from: loserId.toString(),
            to: keeperId.toString(),
            singleField: singleCount,
            arrayField: arrayCount,
          })
        }
      }

      if (APPLY) {
        await Lead.updateOne(
          { _id: loserId },
          { $set: { isDelete: true, updatedAt: new Date() } },
        ).exec()
      }
    }
  }

  loggerProvider.logger.info('[dedupeLeadsByMobile] done', {
    mode: APPLY ? 'APPLY' : 'DRY-RUN',
    duplicateGroups: groups.length,
    leadsToSoftDelete: totalLosers,
    referencesReparented: totalReparented,
  })

  if (!APPLY && groups.length > 0) {
    loggerProvider.logger.info('[dedupeLeadsByMobile] re-run with --apply to perform the merge')
  }
}

dedupeLeadsByMobile()
  .then(async () => {
    await mongoose.disconnect()
    process.exit(0)
  })
  .catch(async (err) => {
    loggerProvider.logger.error('[dedupeLeadsByMobile] failed', { error: err.message, stack: err.stack })
    await mongoose.disconnect().catch(() => {})
    process.exit(1)
  })
