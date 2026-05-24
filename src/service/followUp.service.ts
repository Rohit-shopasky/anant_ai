import { AppointmentTemplateType, LeadStatus, UserProfile } from '../typings'
import { badRequest, isNil, notFoundData } from '../utils'
import {
  MongoFollowUpRepository,
  MongoLeadRepository,
  FollowUpStatus,
  FollowUpHistoryAction,
  FollowUpRemovedReason,
  toObjectId,
} from '@anantai/common'
import { LoggerProvider } from '../provider/logger.provider'
import { CreateFollowUpDto, UpdateFollowUpDto } from '../dto'
import { TimezoneUtil } from '../utils/timezone.util'
import { FollowUpHistoryService } from './followUpHistory.service'
import { LeadService } from './lead.service'
import { SocialService } from './social.service'

const loggerProvider = LoggerProvider.Instance

export class FollowUpService {
  private static instance: FollowUpService
  private readonly followUpRepository: MongoFollowUpRepository
  private readonly leadRepository: MongoLeadRepository

  constructor() {
    this.followUpRepository = new MongoFollowUpRepository()
    this.leadRepository = new MongoLeadRepository()
  }

  async create(data: CreateFollowUpDto, userProfile: UserProfile) {
    try {
      // Fetch lead to denormalize leadNumber, name, referenceId
      const lead = await this.leadRepository.getLead({
        _id: toObjectId(data.leadId),
        orgId: toObjectId(userProfile.orgId),
      })
      if (!lead) throw notFoundData('Lead not found')
      if ((lead as any).status === LeadStatus.DEACTIVATED || (lead as any).isBlock === true) {
        throw badRequest('Cannot create follow-up for a deactivated lead')
      }

      // Save follow-up to FollowUp collection (history)
      const result = await this.followUpRepository.save({
        leadId: toObjectId(data.leadId),
        orgId: toObjectId(userProfile.orgId),
        leadNumber: (lead as any).leadNumber,
        leadName: (lead as any).name,
        referenceId: (lead as any).referenceId,
        followUpDate: new Date(data.followUpDate),
        notes: data.notes,
        assignToUserId: data.assignToUserId ? toObjectId(data.assignToUserId) : undefined,
        status: FollowUpStatus.PENDING,
        isDelete: false,
        createdBy: toObjectId(userProfile.userId),
        updatedBy: toObjectId(userProfile.userId),
      } as any)

      // Update currentFollowUp on Lead + increment followupCounts
      await this.leadRepository.updateLead(
        { _id: toObjectId(data.leadId), orgId: toObjectId(userProfile.orgId) },
        {
          currentFollowUp: {
            followUpId: result._id,
            followUpDate: new Date(data.followUpDate),
            status: FollowUpStatus.PENDING,
            assignToUserId: data.assignToUserId ? toObjectId(data.assignToUserId) : undefined,
            notes: data.notes,
          },
          followUpDate: new Date(data.followUpDate),
          requiredFollowup: true,
          $inc: { followupCounts: 1 },
        } as any,
      )

      await FollowUpHistoryService.Instance.record({
        followUpId: String(result._id),
        leadId: data.leadId,
        orgId: userProfile.orgId,
        userId: userProfile.userId,
        action: FollowUpHistoryAction.CREATED,
        newValues: {
          followUpDate: new Date(data.followUpDate).toISOString(),
          notes: data.notes ?? null,
          status: FollowUpStatus.PENDING,
          assignToUserId: data.assignToUserId ?? null,
        },
        description: 'Follow up created',
      })

      return result
    } catch (error: any) {
      loggerProvider.logger.error('createFollowUp_Error', {
        error: error.message,
        stack: error.stack,
        leadId: data.leadId,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  async getAll(orgId: string, query: Record<string, any>) {
    try {
      const {
        skip = 0,
        limit = 25,
        sortBy = 'followUpDate',
        orderBy = 'DESC',
        leadId,
        status,
        search,
        isOverdue,
        todayFollowUp,
        todayOverDueFollowUp,
        startDate,
        endDate,
        updatedStartDate,
        updatedEndDate,
        assignToUserId,
        includeCounts,
      } = query

      // Spec caps page size at 100.
      const numericLimit = Math.min(Math.max(Number(limit) || 25, 1), 100)
      const numericSkip = Math.max(Number(skip) || 0, 0)
      const sortDir: 1 | -1 = orderBy === 'ASC' ? 1 : -1
      const wantCounts = includeCounts === true || String(includeCounts) === 'true'
      const wantOverdueList = isOverdue === true || String(isOverdue) === 'true'

      // ---- Cross-cutting fragments (apply to all facets when counts are on) ----
      // baseMatch: tenant + soft-delete + cross-tab list filters that should
      // narrow every count (assignToUserId, search, leadId).
      const baseMatch: any = {
        orgId: toObjectId(orgId),
        isDelete: false,
      }
      if (leadId) baseMatch.leadId = toObjectId(leadId)
      if (assignToUserId) baseMatch.assignToUserId = toObjectId(assignToUserId)
      if (search) {
        const leadNum = Number(search)
        const searchConditions: any[] = [
          { leadName: { $regex: search, $options: 'i' } },
          { referenceId: { $regex: search, $options: 'i' } },
        ]
        if (!isNaN(leadNum)) {
          searchConditions.push({ leadNumber: leadNum })
        }
        baseMatch.$or = searchConditions
      }

      // dateMatch: followUpDate window. Applied to all/pending/completed and
      // to the list (unless isOverdue takes over). NOT applied to overdue.
      const dateMatch: any = {}
      if (startDate || endDate) {
        const range: any = {}
        if (startDate) range.$gte = TimezoneUtil.startOfDayUTC(startDate)
        if (endDate) range.$lte = TimezoneUtil.endOfDayUTC(endDate)
        dateMatch.followUpDate = range
      }

      // overdueMatch: spec — status: PENDING AND followUpDate < now(),
      // ignoring startDate/endDate. Honors assignToUserId / search / leadId
      // via baseMatch.
      const now = new Date()
      const overdueMatch: any = {
        ...baseMatch,
        status: FollowUpStatus.PENDING,
        followUpDate: { $lt: now },
      }

      // ---- Counts path: single $facet round-trip ----
      // Use the facet pipeline when includeCounts is requested. When
      // isOverdue=true is passed alongside, the list pipeline ignores
      // startDate/endDate/status per spec.
      if (wantCounts) {
        const listMatch = wantOverdueList
          ? overdueMatch
          : {
              ...baseMatch,
              ...dateMatch,
              ...(status ? { status } : {}),
            }

        const result = await this.followUpRepository.aggregateWithCounts({
          baseMatch,
          dateMatch,
          listMatch,
          overdueMatch,
          sort: { [sortBy]: sortDir },
          skip: numericSkip,
          limit: numericLimit,
          includeCounts: true,
        })
        return { ...result, skip: numericSkip, limit: numericLimit }
      }

      // ---- Legacy path (unchanged behavior aside from limit cap) ----
      // Existing callers (lead/patient detail, calendar dot fetch, export)
      // continue down this path. todayFollowUp / todayOverDueFollowUp and
      // updatedStartDate/updatedEndDate are only meaningful here.
      let filter: any = { ...baseMatch }
      if (status) filter.status = status

      // Overdue: PENDING follow-ups where followUpDate < now (formalized by spec)
      if (wantOverdueList) {
        filter.status = FollowUpStatus.PENDING
        filter.followUpDate = { $lt: now }
      }
      // Today's follow-ups: PENDING follow-ups scheduled for today
      if (todayFollowUp === true) {
        filter.status = FollowUpStatus.PENDING
        filter.followUpDate = {
          $gte: TimezoneUtil.startOfDayUTC(new Date()),
          $lte: TimezoneUtil.endOfDayUTC(new Date()),
        }
      }
      // Today + overdue: PENDING follow-ups where followUpDate <= end of today
      if (todayOverDueFollowUp === true) {
        filter.status = FollowUpStatus.PENDING
        filter.followUpDate = { $lte: TimezoneUtil.endOfDayUTC(new Date()) }
      }

      // Date range filtering. Two independent windows are supported:
      //  - startDate/endDate   → followUpDate window (scheduled date)
      //  - updatedStartDate/updatedEndDate → updatedAt window (last-edited)
      // If both are supplied, return the OR-union so the export flow can
      // pick up follow-ups that were rescheduled out of the followUpDate
      // window but edited inside the updatedAt window.
      const hasFollowUpRange = !!(startDate || endDate)
      const hasUpdatedRange = !!(updatedStartDate || updatedEndDate)

      if (hasFollowUpRange && hasUpdatedRange) {
        const followUpRange: any = {}
        if (startDate) followUpRange.$gte = TimezoneUtil.startOfDayUTC(startDate)
        if (endDate) followUpRange.$lte = TimezoneUtil.endOfDayUTC(endDate)
        const updatedRange: any = {}
        if (updatedStartDate) updatedRange.$gte = TimezoneUtil.startOfDayUTC(updatedStartDate)
        if (updatedEndDate) updatedRange.$lte = TimezoneUtil.endOfDayUTC(updatedEndDate)
        // Use $and so this OR can coexist with the search $or below.
        filter.$and = [
          { $or: [{ followUpDate: followUpRange }, { updatedAt: updatedRange }] },
        ]
      } else if (hasFollowUpRange && !wantOverdueList) {
        filter.followUpDate = filter.followUpDate || {}
        if (startDate) filter.followUpDate.$gte = TimezoneUtil.startOfDayUTC(startDate)
        if (endDate) filter.followUpDate.$lte = TimezoneUtil.endOfDayUTC(endDate)
      } else if (hasUpdatedRange) {
        filter.updatedAt = {}
        if (updatedStartDate) filter.updatedAt.$gte = TimezoneUtil.startOfDayUTC(updatedStartDate)
        if (updatedEndDate) filter.updatedAt.$lte = TimezoneUtil.endOfDayUTC(updatedEndDate)
      }

      const [data, total] = await Promise.all([
        this.followUpRepository.find(filter, {
          skip: numericSkip,
          limit: numericLimit,
          sort: { [sortBy]: sortDir },
        }),
        this.followUpRepository.countDocuments(filter),
      ])

      return { data, total, skip: numericSkip, limit: numericLimit }
    } catch (error: any) {
      loggerProvider.logger.error('getAllFollowUps_Error', {
        error: error.message,
        stack: error.stack,
        orgId,
      })
      throw error
    }
  }

  // Calendar-dots endpoint. Returns the distinct local-day (Asia/Kolkata)
  // date strings inside [startDate, endDate] that have at least one matching
  // follow-up. Drives the FE month-calendar dot rendering without paying the
  // full-document fetch cost.
  async getCalendarDates(
    orgId: string,
    query: { startDate: string; endDate: string; assignToUserId?: string; status?: string; search?: string },
  ): Promise<{ dates: string[] }> {
    try {
      const match: any = {
        orgId: toObjectId(orgId),
        isDelete: false,
        followUpDate: {
          $gte: new Date(query.startDate),
          $lte: new Date(query.endDate),
        },
      }
      if (query.status) match.status = query.status
      if (query.assignToUserId) match.assignToUserId = toObjectId(query.assignToUserId)
      if (query.search?.trim()) {
        const search = query.search.trim()
        const leadNum = Number(search)
        const searchConditions: any[] = [
          { leadName: { $regex: search, $options: 'i' } },
          { referenceId: { $regex: search, $options: 'i' } },
        ]
        if (!isNaN(leadNum)) {
          searchConditions.push({ leadNumber: leadNum })
        }
        match.$or = searchConditions
      }

      const dates = await this.followUpRepository.getCalendarDates(match)
      return { dates }
    } catch (error: any) {
      loggerProvider.logger.error('getFollowUpCalendarDates_Error', {
        error: error.message,
        stack: error.stack,
        orgId,
        query,
      })
      throw error
    }
  }

  async getById(followUpId: string, orgId: string) {
    try {
      const followUp = await this.followUpRepository.findOne({
        _id: toObjectId(followUpId),
        orgId: toObjectId(orgId),
        isDelete: false,
      })
      if (!followUp) throw notFoundData('Follow up not found')
      return followUp
    } catch (error: any) {
      loggerProvider.logger.error('getFollowUpById_Error', {
        error: error.message,
        stack: error.stack,
        followUpId,
      })
      throw error
    }
  }

  async update(followUpId: string, data: UpdateFollowUpDto, userProfile: UserProfile) {
    try {
      // Capture before snapshot so we can diff against the saved state for the
      // history audit log.
      const before = await this.followUpRepository.findById(followUpId)
      if (!before) throw notFoundData('Follow up not found')

      const updateData: any = {
        updatedBy: toObjectId(userProfile.userId),
      }
      if (data.followUpDate) updateData.followUpDate = new Date(data.followUpDate)
      if (data.notes !== undefined) updateData.notes = data.notes
      if (data.status) updateData.status = data.status
      if (data.assignToUserId) updateData.assignToUserId = toObjectId(data.assignToUserId)

      await this.followUpRepository.update(
        { _id: toObjectId(followUpId), orgId: toObjectId(userProfile.orgId) },
        updateData,
      )

      const updated = await this.followUpRepository.findById(followUpId)
      if (!updated) throw notFoundData('Follow up not found')

      // Build per-field history entries. We normalize values (Date→ISO,
      // ObjectId→string) before diffing so the comparison matches.
      const prevSnap = {
        followUpDate: (before as any).followUpDate
          ? new Date((before as any).followUpDate).toISOString()
          : null,
        notes: (before as any).notes ?? null,
        status: (before as any).status ?? null,
        assignToUserId: (before as any).assignToUserId
          ? String((before as any).assignToUserId)
          : null,
      }
      const nextSnap: Record<string, any> = {}
      if (data.followUpDate !== undefined) {
        nextSnap.followUpDate = new Date(data.followUpDate).toISOString()
      }
      if (data.notes !== undefined) nextSnap.notes = data.notes ?? null
      if (data.status !== undefined) nextSnap.status = data.status ?? null
      if (data.assignToUserId !== undefined) {
        nextSnap.assignToUserId = data.assignToUserId
          ? String(data.assignToUserId)
          : null
      }

      const fieldToAction: Record<string, FollowUpHistoryAction> = {
        followUpDate: FollowUpHistoryAction.DATE_CHANGED,
        notes: FollowUpHistoryAction.NOTES_CHANGED,
        status: FollowUpHistoryAction.STATUS_CHANGED,
        assignToUserId: FollowUpHistoryAction.ASSIGNEE_CHANGED,
      }
      const diff = FollowUpHistoryService.diff(prevSnap, nextSnap, Object.keys(fieldToAction))
      for (const field of diff.changedFields) {
        await FollowUpHistoryService.Instance.record({
          followUpId,
          leadId: String((updated as any).leadId),
          orgId: userProfile.orgId,
          userId: userProfile.userId,
          action: fieldToAction[field],
          changedFields: [field],
          oldValues: { [field]: diff.oldValues[field] },
          newValues: { [field]: diff.newValues[field] },
        })
      }

      // Sync the parent Lead. We always mirror back to the lead so any date
      // edit on the FollowUp surfaces on the lead — not only when the
      // follow-up happened to be the lead's currentFollowUp at edit time.
      const lead = await this.leadRepository.getLead({
        _id: toObjectId(updated.leadId),
        orgId: toObjectId(userProfile.orgId),
      })

      if (lead) {
        const isCurrent = (lead as any).currentFollowUp?.followUpId?.toString() === followUpId
        const isClosed =
          updated.status === FollowUpStatus.COMPLETED || updated.status === FollowUpStatus.CANCELLED
        const leadUpdate: any = {}

        if (isClosed) {
          // Closing a follow-up: only clear/relax the lead if the closed
          // follow-up was the active one. Otherwise leave the lead untouched.
          if (isCurrent) {
            leadUpdate.currentFollowUp = null
          }
        } else {
          // Still PENDING (or status unchanged & previously PENDING) — promote
          // this follow-up to be the lead's currentFollowUp and mirror its
          // date onto lead.followUpDate so list filters stay accurate.
          leadUpdate.currentFollowUp = {
            followUpId: toObjectId(followUpId),
            followUpDate: updated.followUpDate,
            status: updated.status,
            assignToUserId: (updated as any).assignToUserId || undefined,
            notes: updated.notes,
          }
          if (data.followUpDate) {
            leadUpdate.followUpDate = new Date(data.followUpDate)
          }
        }

        if (Object.keys(leadUpdate).length > 0) {
          await this.leadRepository.updateLead(
            { _id: toObjectId(updated.leadId), orgId: toObjectId(userProfile.orgId) },
            leadUpdate,
          )
        }
      }

      return { message: 'Follow up updated successfully', data: updated }
    } catch (error: any) {
      loggerProvider.logger.error('updateFollowUp_Error', {
        error: error.message,
        stack: error.stack,
        followUpId,
      })
      throw error
    }
  }

  async delete(followUpId: string, userProfile: UserProfile) {
    try {
      const before = await this.followUpRepository.findById(followUpId)

      await this.followUpRepository.update(
        { _id: toObjectId(followUpId), orgId: toObjectId(userProfile.orgId) },
        { isDelete: true, updatedBy: toObjectId(userProfile.userId) } as any,
      )

      // If deleted follow-up is the current one on Lead, clear it
      const lead = await this.leadRepository.getLead({
        'currentFollowUp.followUpId': toObjectId(followUpId),
        orgId: toObjectId(userProfile.orgId),
      } as any)

      if (lead) {
        await this.leadRepository.updateLead(
          { _id: lead._id, orgId: toObjectId(userProfile.orgId) },
          { currentFollowUp: null, requiredFollowup: false } as any,
        )
      }

      await FollowUpHistoryService.Instance.record({
        followUpId,
        leadId: before ? String((before as any).leadId) : undefined,
        orgId: userProfile.orgId,
        userId: userProfile.userId,
        action: FollowUpHistoryAction.DELETED,
        oldValues: before
          ? {
              followUpDate: (before as any).followUpDate
                ? new Date((before as any).followUpDate).toISOString()
                : null,
              notes: (before as any).notes ?? null,
              status: (before as any).status ?? null,
              assignToUserId: (before as any).assignToUserId
                ? String((before as any).assignToUserId)
                : null,
            }
          : undefined,
        description: 'Follow up deleted',
      })

      return { message: 'Follow up deleted successfully' }
    } catch (error: any) {
      loggerProvider.logger.error('deleteFollowUp_Error', {
        error: error.message,
        stack: error.stack,
        followUpId,
      })
      throw error
    }
  }

  // Append a free-form comment to a follow-up. Comments are persisted as
  // history rows with action=COMMENT_ADDED so the audit trail and the
  // comment thread share one source of truth.
  async addComment(followUpId: string, comment: string, userProfile: UserProfile) {
    try {
      const text = (comment ?? '').trim()
      if (!text) throw notFoundData('Comment cannot be empty')

      const followUp = await this.followUpRepository.findOne({
        _id: toObjectId(followUpId),
        orgId: toObjectId(userProfile.orgId),
        isDelete: false,
      })
      if (!followUp) throw notFoundData('Follow up not found')

      await FollowUpHistoryService.Instance.record({
        followUpId,
        leadId: String((followUp as any).leadId),
        orgId: userProfile.orgId,
        userId: userProfile.userId,
        action: FollowUpHistoryAction.COMMENT_ADDED,
        newValues: { comment: text },
        description: 'Comment added',
      })

      return { message: 'Comment added' }
    } catch (error: any) {
      loggerProvider.logger.error('addFollowUpComment_Error', {
        error: error.message,
        stack: error.stack,
        followUpId,
      })
      throw error
    }
  }

  /**
   * Soft-remove every open follow-up belonging to a lead when that lead is
   * deactivated. Records the deactivation timestamp + reason on each follow-up
   * (so the audit list keeps lead name, mobile, assignee, removed-at, reason)
   * and clears the lead's currentFollowUp pointer. Idempotent — calling it
   * again on a lead with no open follow-ups is a no-op.
   */
  async removeForDeactivatedLead(
    leadId: string,
    userProfile: UserProfile,
  ): Promise<{ removedCount: number }> {
    try {
      const orgId = userProfile.orgId
      const openFollowUps = await this.followUpRepository.find({
        leadId: toObjectId(leadId),
        orgId: toObjectId(orgId),
        isDelete: false,
      })

      if (openFollowUps.length === 0) {
        return { removedCount: 0 }
      }

      const removedAt = TimezoneUtil.nowUTC()

      await this.followUpRepository.update(
        {
          leadId: toObjectId(leadId),
          orgId: toObjectId(orgId),
          isDelete: false,
        },
        {
          isDelete: true,
          removedAt,
          removedReason: FollowUpRemovedReason.LEAD_DEACTIVATED,
          updatedBy: toObjectId(userProfile.userId),
        } as any,
      )

      await this.leadRepository.updateLead(
        { _id: toObjectId(leadId), orgId: toObjectId(orgId) },
        { currentFollowUp: null, requiredFollowup: false } as any,
      )

      await Promise.all(
        openFollowUps.map((fu: any) =>
          FollowUpHistoryService.Instance.record({
            followUpId: String(fu._id),
            leadId,
            orgId,
            userId: userProfile.userId,
            action: FollowUpHistoryAction.LEAD_DEACTIVATED,
            oldValues: {
              followUpDate: fu.followUpDate ? new Date(fu.followUpDate).toISOString() : null,
              notes: fu.notes ?? null,
              status: fu.status ?? null,
              assignToUserId: fu.assignToUserId ? String(fu.assignToUserId) : null,
              leadName: fu.leadName ?? null,
              referenceId: fu.referenceId ?? null,
            },
            newValues: {
              isDelete: true,
              removedAt: removedAt.toISOString(),
              removedReason: FollowUpRemovedReason.LEAD_DEACTIVATED,
            },
            description: 'Follow up auto-removed because the lead was deactivated',
          }),
        ),
      )

      return { removedCount: openFollowUps.length }
    } catch (error: any) {
      loggerProvider.logger.error('removeForDeactivatedLead_Error', {
        error: error.message,
        stack: error.stack,
        leadId,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  async getHistory(
    followUpId: string,
    orgId: string,
    opts: { skip?: number; limit?: number } = {},
  ) {
    // Confirm the follow-up exists in this org so we don't leak history across
    // tenants if a stray ObjectId is supplied.
    const followUp = await this.followUpRepository.findOne({
      _id: toObjectId(followUpId),
      orgId: toObjectId(orgId),
    })
    if (!followUp) throw notFoundData('Follow up not found')
    return await FollowUpHistoryService.Instance.list(followUpId, orgId, opts)
  }

  // Cron-invoked dispatcher: finds PENDING follow-ups whose followUpDate has
  // passed and that haven't been sent yet, fires the FOLLOW_UP_REMINDER
  // WhatsApp template, and stamps `lastSentAt` to keep the send idempotent.
  //
  // Designed to be called every ~5 minutes by an external scheduler. Each
  // record is processed individually so one bad lead (missing mobile, send
  // failure) doesn't poison the whole batch — failures are recorded on the
  // record itself (`sendAttempts` / `lastSendError`) and skipped on subsequent
  // runs until an admin resets them.
  async dispatchDueFollowUps(
    orgId: string,
    options: { limit?: number; dryRun?: boolean } = {},
  ): Promise<{ processed: number; sent: number; failed: number; skipped: number; dryRun: boolean }> {
    const batchLimit = Math.min(Math.max(options.limit ?? 100, 1), 500)
    const dryRun = options.dryRun === true
    try {
      const now = new Date()
      const due = await this.followUpRepository.find(
        {
          orgId: toObjectId(orgId),
          isDelete: false,
          status: FollowUpStatus.PENDING,
          followUpDate: { $lte: now },
          $or: [{ lastSentAt: null }, { lastSentAt: { $exists: false } }],
        } as any,
        { sort: { followUpDate: 1 }, limit: batchLimit },
      )

      if (!due.length) {
        return { processed: 0, sent: 0, failed: 0, skipped: 0, dryRun }
      }
      if (dryRun) {
        return { processed: due.length, sent: 0, failed: 0, skipped: due.length, dryRun }
      }

      let sent = 0
      let failed = 0
      let skipped = 0

      for (const fu of due as any[]) {
        const followUpId = String(fu._id)
        const prevAttempts = Number(fu.sendAttempts ?? 0)
        try {
          const userInfo = await LeadService.Instance.getUserNameAndMobileNumberOfUser(
            { leadId: fu.leadId },
            orgId,
          )
          if (!userInfo?.mobileNumber) {
            await this.followUpRepository.update(
              { _id: toObjectId(followUpId) } as any,
              {
                sendAttempts: prevAttempts + 1,
                lastSendError: 'Lead has no mobile number',
              } as any,
            )
            skipped++
            continue
          }

          const result = await SocialService.Instance.sendTemplateMessageToUser(
            userInfo.mobileNumber,
            AppointmentTemplateType.FOLLOW_UP_REMINDER,
            orgId,
            { username: userInfo.username },
          )

          // sendTemplateMessageToUser returns a "skipping" message instead of
          // throwing when the template isn't configured for the org. Treat
          // that as a soft failure so the record gets retried after the admin
          // wires the template up.
          const wasSkipped = String((result as any)?.message ?? '')
            .toLowerCase()
            .includes('skipping')
          if (wasSkipped) {
            await this.followUpRepository.update(
              { _id: toObjectId(followUpId) } as any,
              {
                sendAttempts: prevAttempts + 1,
                lastSendError: (result as any)?.message ?? 'Template not configured',
              } as any,
            )
            skipped++
            continue
          }

          await this.followUpRepository.update(
            { _id: toObjectId(followUpId) } as any,
            {
              lastSentAt: new Date(),
              sendAttempts: prevAttempts + 1,
              lastSendError: null,
            } as any,
          )
          sent++
        } catch (error: any) {
          await this.followUpRepository.update(
            { _id: toObjectId(followUpId) } as any,
            {
              sendAttempts: prevAttempts + 1,
              lastSendError: error?.message ?? 'Unknown error',
            } as any,
          )
          failed++
          loggerProvider.logger.error('dispatchDueFollowUps_RecordError', {
            error: error?.message,
            stack: error?.stack,
            followUpId,
            orgId,
          })
        }
      }

      return { processed: due.length, sent, failed, skipped, dryRun }
    } catch (error: any) {
      loggerProvider.logger.error('dispatchDueFollowUps_Error', {
        error: error.message,
        stack: error.stack,
        orgId,
      })
      throw error
    }
  }

  public static get Instance() {
    try {
      if (isNil(this.instance)) this.instance = new this()
      return this.instance
    } catch (error: any) {
      loggerProvider.logger.error('getInstance_Error', { error: error.message, stack: error.stack })
      throw error
    }
  }
}
