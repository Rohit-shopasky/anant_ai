/**
 * One-off backfill wrapping legacy `ivf_oocytes` docs into synthetic
 * `ivf_oocyte_batches`.
 *
 * Pre-batch oocytes were created one-per-egg with no batch grouping. The new
 * Freezing UI groups eggs by batch, so legacy rows need a synthetic batch to
 * render correctly. Grouping rule: same (orgId, ivfCycleId, opuPickupId,
 * source, freezeLocation-signature) → same batch. Different freezeLocations
 * mean physically separate slots, so they get separate batches.
 *
 * For each group:
 *   1. Create one IVFOocyteBatch doc with the next per-cycle batchNumber
 *      and the group's location + count.
 *   2. Update every oocyte in the group with batchId + numberInBatch (ordered
 *      by createdAt then oocyteNumber so historical order is preserved).
 *
 * Idempotent: oocytes that already have batchId are skipped, so re-running
 * the script is safe.
 *
 * Run:
 *   npx ts-node src/scripts/backfillOocyteBatches.ts
 */
import mongoose from 'mongoose'
import { IVFOocyte, IVFOocyteBatch } from '@anantai/common'
import { MongoConnectionManager } from '../database/mongo/connection/mongoConnection'
import { LoggerProvider } from '../provider/logger.provider'

const loggerProvider = LoggerProvider.Instance

// Deterministic signature of a freezeLocation. null-ish coords collapse to
// empty strings so "no location" rows still cluster sensibly. Order of keys
// is fixed; do not reorder without re-running the migration.
function locationSignature(loc: any): string {
  const l = loc || {}
  return [
    l.tankId || '',
    l.canister || '',
    l.globules || '',
    l.vizoColour || '',
    l.storm || '',
    l.cane || '',
    l.position || '',
  ].join('|')
}

interface LegacyOocyte {
  _id: mongoose.Types.ObjectId
  orgId: mongoose.Types.ObjectId
  ivfCycleId: mongoose.Types.ObjectId
  patientId: mongoose.Types.ObjectId
  opuPickupId: mongoose.Types.ObjectId
  oocyteNumber: number
  source: string
  freezeLocation?: any
  notes?: string
  createdBy?: mongoose.Types.ObjectId
  createdAt: Date
}

async function backfillOocyteBatches(): Promise<void> {
  await MongoConnectionManager.getInstance().connect()
  loggerProvider.logger.info('[backfillOocyteBatches] connected to MongoDB')

  // Only touch rows that haven't been migrated yet — keeps the script idempotent.
  const legacy: LegacyOocyte[] = await IVFOocyte.find({
    $or: [{ batchId: { $exists: false } }, { batchId: null }],
    isDelete: false,
  })
    .sort({ orgId: 1, ivfCycleId: 1, createdAt: 1, oocyteNumber: 1 })
    .select({
      orgId: 1,
      ivfCycleId: 1,
      patientId: 1,
      opuPickupId: 1,
      oocyteNumber: 1,
      source: 1,
      freezeLocation: 1,
      notes: 1,
      createdBy: 1,
      createdAt: 1,
    })
    .lean()

  loggerProvider.logger.info(
    `[backfillOocyteBatches] ${legacy.length} legacy oocyte(s) need batch wrapping`,
  )
  if (legacy.length === 0) return

  // Group by (cycle, pickup, source, location). Within a cycle the batches
  // are then numbered in first-occurrence order.
  const groupKey = (o: LegacyOocyte): string =>
    [
      String(o.orgId),
      String(o.ivfCycleId),
      String(o.opuPickupId),
      o.source,
      locationSignature(o.freezeLocation),
    ].join('::')

  const groups = new Map<string, LegacyOocyte[]>()
  for (const o of legacy) {
    const k = groupKey(o)
    if (!groups.has(k)) groups.set(k, [])
    groups.get(k)!.push(o)
  }

  // Per-cycle batchNumber starts after the current max already in the batches
  // collection. Lookup once per cycle on first encounter, cache thereafter.
  const cycleNextBatchNumber = new Map<string, number>()
  async function takeNextBatchNumber(orgId: mongoose.Types.ObjectId, cycleId: mongoose.Types.ObjectId): Promise<number> {
    const key = `${orgId}::${cycleId}`
    if (cycleNextBatchNumber.has(key)) {
      const next = cycleNextBatchNumber.get(key)! + 1
      cycleNextBatchNumber.set(key, next)
      return next
    }
    const last = await IVFOocyteBatch.findOne({ orgId, ivfCycleId: cycleId, isDelete: false })
      .sort({ batchNumber: -1 })
      .select({ batchNumber: 1 })
      .lean()
    const next = ((last as any)?.batchNumber || 0) + 1
    cycleNextBatchNumber.set(key, next)
    return next
  }

  let batchesCreated = 0
  let oocytesUpdated = 0

  for (const [, eggs] of groups) {
    // Sort oocytes within the group by historical order so numberInBatch
    // reflects insertion sequence.
    eggs.sort((a, b) => {
      const ta = +new Date(a.createdAt)
      const tb = +new Date(b.createdAt)
      if (ta !== tb) return ta - tb
      return (a.oocyteNumber || 0) - (b.oocyteNumber || 0)
    })

    const sample = eggs[0]
    const batchNumber = await takeNextBatchNumber(sample.orgId, sample.ivfCycleId)
    const batch = await IVFOocyteBatch.create({
      ivfCycleId: sample.ivfCycleId,
      patientId: sample.patientId,
      orgId: sample.orgId,
      opuPickupId: sample.opuPickupId,
      batchNumber,
      maturityClass: sample.source,
      count: eggs.length,
      freezeLocation: sample.freezeLocation || undefined,
      notes: sample.notes,
      createdBy: sample.createdBy,
      updatedBy: sample.createdBy,
      isDelete: false,
    })
    batchesCreated++

    // Bulk-update the oocyte rows in this group with batchId + numberInBatch.
    const ops = eggs.map((o, i) => ({
      updateOne: {
        filter: { _id: o._id },
        update: { $set: { batchId: batch._id, numberInBatch: i + 1 } },
      },
    }))
    const res = await IVFOocyte.bulkWrite(ops, { ordered: false })
    oocytesUpdated += res.modifiedCount || 0
  }

  loggerProvider.logger.info(
    `[backfillOocyteBatches] done: ${batchesCreated} batch(es) created, ${oocytesUpdated} oocyte(s) updated`,
  )
}

backfillOocyteBatches()
  .then(() => {
    loggerProvider.logger.info('[backfillOocyteBatches] completed successfully')
    process.exit(0)
  })
  .catch((err) => {
    loggerProvider.logger.error('[backfillOocyteBatches] failed', {
      error: err?.message,
      stack: err?.stack,
    })
    process.exit(1)
  })
