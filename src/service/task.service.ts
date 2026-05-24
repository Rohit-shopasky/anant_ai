import { ActivityType, AppointmentStatus, ITask, UserProfile } from '../typings'
import { Messages } from '../constants'
import { isNil, notFoundData, badRequest, syncTimelineStatusForTask } from '../utils'
import { MongoTaskRepository, MongoUserRepository, MongoOrganizationMasterDataRepository, toObjectId, TaskHistoryAction } from '@anantai/common'
import { LoggerProvider } from '../provider/logger.provider'
import { UUIDTypes } from 'uuid'
import { AddActivityDto, ScheduleCallDto } from '../dto'
import { Transactional } from '@anantai/common'
import { ActivityService } from './activity.service'
import { FormValidationService } from './formValidation.service'
import { FormResponseService } from './formResponse.service'
import { RedisService } from './redis.service'
import { TaskHistoryService } from './taskHistory.service'
import { TimezoneUtil } from '../utils/timezone.util'
import { Types } from 'mongoose'
import { Task, TaskStatus } from '@anantai/common'
import { Patient } from '@anantai/common'
import { Report } from '@anantai/common'

const loggerProvider = LoggerProvider.Instance
export class TasksService {
  private static instance: TasksService
  private readonly taskRepository: MongoTaskRepository
  private readonly userRepository: MongoUserRepository
  private readonly orgMasterDataRepo: MongoOrganizationMasterDataRepository
  constructor() {
    this.taskRepository = new MongoTaskRepository()
    this.userRepository = new MongoUserRepository()
    this.orgMasterDataRepo = new MongoOrganizationMasterDataRepository()
  }

  async saveTasks(task: Omit<ITask, 'taskId'>, options = {}): Promise<ITask> {
    try {
      // Auto-assign sequential task number if not provided
      if (!(task as any).taskNumber && task.orgId) {
        ;(task as any).taskNumber = await this.getNextTaskNumber(String(task.orgId))
      }
      const result = await this.taskRepository.saveTask(task as any, options)
      const savedId = String((result as any)?._id || (result as any)?.taskId || '')
      if (savedId && task.createdBy) {
        await TaskHistoryService.Instance.record({
          taskId: savedId,
          orgId: String(task.orgId),
          userId: task.createdBy,
          action: TaskHistoryAction.CREATED,
          newValues: {
            title: task.title,
            status: task.status,
            assignToUserId: task.assignToUserId ? String(task.assignToUserId) : null,
            priority: task.priority ?? null,
            category: task.category ?? null,
            dueDate: task.dueDate ?? null,
          },
          description: 'Task created',
          session: (options as any)?.session,
        })
      }
      return result as any
    } catch (error: any) {
      loggerProvider.logger.error('saveTasks_Error', {
        error: error.message,
        stack: error.stack,
        leadId: task.leadId,
        orgId: task.orgId,
      })
      throw error
    }
  }

  async markComplete(taskId: string, userId: UUIDTypes, orgId: string): Promise<{ message: string }> {
    try {
      const before = await this.taskRepository.findById(taskId)
      if (before && (before as any).status !== AppointmentStatus.COMPLETED) {
        this.assertFormSubmittedIfRequired(before)
      }
      await this.taskRepository.updateTask(
        {
          taskId: toObjectId(taskId),
          assignToUserId: toObjectId(userId),
          orgId: toObjectId(orgId),
        },
        {
          status: AppointmentStatus.COMPLETED,
          updatedBy: toObjectId(userId),
        },
      )
      const justCompleted = !!before && (before as any).status !== AppointmentStatus.COMPLETED
      if (justCompleted) {
        await TaskHistoryService.Instance.record({
          taskId,
          orgId,
          userId,
          action: TaskHistoryAction.STATUS_CHANGED,
          changedFields: ['status'],
          oldValues: { status: (before as any).status },
          newValues: { status: AppointmentStatus.COMPLETED },
        })
        // Spawn the doctor's review task if the original carries a reviewerDoctorId.
        // Best-effort — completion succeeds even if the spawn fails (logged only).
        await this.spawnReviewTaskIfNeeded(taskId, String(userId), orgId)
      }
      try {
        await syncTimelineStatusForTask(taskId, String(userId), orgId)
      } catch (syncErr: any) {
        loggerProvider.logger.warn('markComplete_TimelineSyncFailed', { taskId, error: syncErr.message })
      }
      return { message: Messages.SUCCESS.TASK_MARKED_COMPLETE }
    } catch (error: any) {
      loggerProvider.logger.error('markComplete_Error', { error: error.message, stack: error.stack, taskId, userId, orgId })
      throw error
    }
  }

  private assertFormSubmittedIfRequired(task: any) {
    if (task?.formConfig?.enabled && !task.formCompletedAt) {
      throw badRequest('This task requires its form to be filled before it can be marked as completed.')
    }
  }

  /**
   * Spawn a follow-up "Review Reports" task assigned to the original task's reviewerDoctorId.
   * Idempotent: a no-op if the original has no reviewerDoctorId, if it's itself a review task
   * (parentTaskId set), or if a review task already exists for it.
   *
   * Best-effort by design — callers should NOT throw if this fails. Any failure is logged so
   * the upstream completion still succeeds even when reviewer config is broken (e.g. doctor
   * has been deleted).
   */
  private async spawnReviewTaskIfNeeded(parentTaskId: string, userId: string, orgId: string): Promise<void> {
    try {
      const parent = await Task.findById(toObjectId(parentTaskId)).lean<any>()
      if (!parent) return
      // Don't review a review — prevents infinite chains.
      if (parent.parentTaskId) return
      if (!parent.reviewerDoctorId) return
      // Idempotency — if a child already exists, don't spawn another.
      const existing = await Task.findOne({
        parentTaskId: parent._id,
        orgId: toObjectId(orgId),
        isDelete: false,
      }).lean()
      if (existing) return

      const taskNumber = await this.getNextTaskNumber(orgId)
      await Task.create({
        title: `Review Reports — ${parent.title}`,
        taskNumber,
        description: `Auto-created review task. Open the parent (#${parent.taskNumber || parent._id}) to view submitted form data and uploaded reports.`,
        category: 'REVIEW',
        assignedRole: 'DOCTOR',
        assignToUserId: parent.reviewerDoctorId,
        patientId: parent.patientId,
        leadId: parent.leadId,
        orgId: toObjectId(orgId),
        status: TaskStatus.PENDING,
        priority: parent.priority || 'MEDIUM',
        // Back-link — review-task UI fetches the parent for read-only form data + reports.
        parentTaskId: parent._id,
        // Inherit timeline so the review task surfaces in the same patient timeline panel
        // as the original. patientTimelineId mirrored when present.
        timelineId: parent.timelineId,
        patientTimelineId: parent.patientTimelineId,
        isSystemManaged: true,
        createdBy: toObjectId(userId),
        updatedBy: toObjectId(userId),
      } as any)
    } catch (error: any) {
      loggerProvider.logger.error('spawnReviewTaskIfNeeded_Error', {
        error: error.message,
        stack: error.stack,
        parentTaskId,
        orgId,
      })
    }
  }

  async getTasks(query: Record<string, any>): Promise<any> {
    try {
      // Tenant guard — task listings must always be scoped to an org.
      // The only known callers (controller + MCP handler) pass orgId
      // from userProfile; this throws loudly if that ever regresses.
      if (!query?.orgId) {
        loggerProvider.logger.error('getTasks_MissingOrgId', { query })
        throw new Error('orgId is required to list tasks')
      }
      // Build mongo filter from query params, only including non-empty values
      const filter: any = { isDelete: false, orgId: toObjectId(query.orgId) }
      // Status filter is tolerant of the display label the UI sends ("In Progress",
      // "Not Started"), case variants ("in_progress"), and the legacy split between
      // PENDING (what addTask writes today) and NOT_STARTED (the canonical TaskStatus
      // value the UI labels as "Not Started"). Without this the strict `===` match
      // returned an empty list whenever the incoming value didn't match the canonical
      // enum string exactly.
      if (query.status) {
        const normalized = String(query.status).toUpperCase().replace(/[\s-]+/g, '_')
        const equivalents: Record<string, string[]> = {
          PENDING: ['PENDING', 'NOT_STARTED'],
          NOT_STARTED: ['PENDING', 'NOT_STARTED'],
          IN_PROGRESS: ['IN_PROGRESS'],
          ON_HOLD: ['ON_HOLD'],
          COMPLETED: ['COMPLETED'],
          CANCELLED: ['CANCELLED'],
        }
        const matches = equivalents[normalized] || [query.status]
        filter.status = matches.length > 1 ? { $in: matches } : matches[0]
      }
      if (query.patientId) filter.patientId = toObjectId(query.patientId)
      if (query.leadId) filter.leadId = toObjectId(query.leadId)
      if (query.assignToUserId) filter.assignToUserId = toObjectId(query.assignToUserId)
      // Priority and category filters tolerate both the canonical uppercase
      // enum (URGENT / CLINICAL / FOLLOW_UP) the UI sends today and the legacy
      // forms older rows were stored with — numeric priority (1–4) from the
      // earlier task-create path, and display labels like "Clinical" or
      // "Follow-up". A single `=` filter on the canonical value would have
      // missed the legacy rows and produced an empty list under those filters.
      if (query.category) {
        const equivalents: Record<string, string[]> = {
          CLINICAL: ['CLINICAL', 'Clinical'],
          ADMINISTRATIVE: ['ADMINISTRATIVE', 'Administrative'],
          FOLLOW_UP: ['FOLLOW_UP', 'Follow-up', 'FollowUp'],
          LAB_TEST: ['LAB_TEST', 'Lab Test', 'LabTest'],
          CONSULTATION: ['CONSULTATION', 'Consultation'],
          BILLING: ['BILLING', 'Billing'],
          OTHER: ['OTHER', 'Other'],
        }
        const matches = equivalents[String(query.category).toUpperCase()] || [query.category]
        filter.category = matches.length > 1 ? { $in: matches } : matches[0]
      }
      if (query.priority) {
        const equivalents: Record<string, Array<string | number>> = {
          URGENT: ['URGENT', 'Urgent', '4', 4],
          HIGH: ['HIGH', 'High', '3', 3],
          MEDIUM: ['MEDIUM', 'Medium', '2', 2],
          LOW: ['LOW', 'Low', '1', 1],
        }
        const matches = equivalents[String(query.priority).toUpperCase()] || [query.priority]
        filter.priority = matches.length > 1 ? { $in: matches } : matches[0]
      }
      // Module-registry scoped reads — tab views pass moduleKey + sectionKey (and optionally refId)
      // to narrow to their domain/section/record. Task.moduleSectionKeys is an array, so a single-pair
      // lookup uses $elemMatch — that ensures both keys match the *same* element rather than crossing
      // (e.g. moduleKey=ivf in one element, sectionKey=anc_visit in another).
      if (query.moduleKey || query.sectionKey) {
        const elem: any = {}
        if (query.moduleKey) elem.moduleKey = query.moduleKey
        if (query.sectionKey) elem.sectionKey = query.sectionKey
        filter.moduleSectionKeys = { $elemMatch: elem }
      }
      if (query.refId) filter.refId = query.refId
      // Treatment-vs-IPD lane filter. Patient page's IPD tab passes 'IPD' to
      // fetch admission tasks; the Treatments tab (and the Tasks tab) leave this
      // blank to show both. Backed by the
      // { patientId, treatmentCategory, status } index on Task.
      if (query.treatmentCategory) filter.treatmentCategory = query.treatmentCategory
      // Free-text search matches title, description, or taskNumber.
      if (query.search && String(query.search).trim() !== '') {
        const raw = String(query.search).trim()
        const safe = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        const regex = new RegExp(safe, 'i')
        const asNumber = Number(raw.replace(/[^0-9]/g, ''))
        const or: any[] = [{ title: regex }, { description: regex }]
        if (!Number.isNaN(asNumber) && asNumber > 0) or.push({ taskNumber: asNumber })
        filter.$or = or
      }

      // Sort — whitelisted in the DTO, but re-guard here.
      const allowedSort = new Set([
        'createdAt', 'updatedAt', 'dueDate', 'priority',
        'status', 'title', 'completedDate', 'taskNumber',
      ])
      const sortBy = allowedSort.has(query.sortBy) ? query.sortBy : 'createdAt'
      const orderBy = String(query.orderBy || 'DESC').toUpperCase() === 'ASC' ? 1 : -1
      const sort: any = { [sortBy]: orderBy }

      // Pagination — if no limit provided, preserve the legacy "all rows"
      // behaviour so non-paginated callers (if any) keep working.
      const skip = Number.isFinite(Number(query.skip)) ? Math.max(0, Number(query.skip)) : 0
      const limit = Number.isFinite(Number(query.limit)) ? Math.max(1, Math.min(200, Number(query.limit))) : undefined

      const options: any = { sort }
      if (limit !== undefined) {
        options.skip = skip
        options.limit = limit
      }

      const [tasks, total] = await Promise.all([
        this.taskRepository.getTasks(filter, options),
        this.taskRepository.countDocuments(filter),
      ])
      if (!tasks?.length) return { data: [], total: total || 0, skip, limit: limit ?? 0 }

      // Enrich with user names (assignTo, createdBy) and patient names so the
      // frontend doesn't have to display raw ObjectIds.
      const userIds = new Set<string>()
      const patientIds = new Set<string>()
      for (const t of tasks as any[]) {
        if (t.assignToUserId) userIds.add(String(t.assignToUserId))
        if (t.createdBy) userIds.add(String(t.createdBy))
        if (t.updatedBy) userIds.add(String(t.updatedBy))
        if (t.patientId) patientIds.add(String(t.patientId))
      }

      const [users, patients] = await Promise.all([
        userIds.size
          ? this.userRepository.getUserList(
              { _id: { $in: Array.from(userIds).map((id) => toObjectId(id)) } } as any,
              { select: 'userName email mobileNumber roles' as any },
            )
          : Promise.resolve([]),
        patientIds.size
          ? Patient.find(
              { _id: { $in: Array.from(patientIds).map((id) => toObjectId(id)) } },
              { name: 1, patientId: 1 },
            ).lean()
          : Promise.resolve([]),
      ])

      const userMap = new Map<string, any>()
      for (const u of users as any[]) userMap.set(String(u._id), u)
      const patientMap = new Map<string, any>()
      for (const p of patients as any[]) patientMap.set(String(p._id), p)

      const formatUser = (id: any) => {
        if (!id) return null
        const u = userMap.get(String(id))
        if (!u) return null
        return {
          userId: String(u._id),
          name: u.userName || u.email || u.mobileNumber || '',
          role: Array.isArray(u.roles) ? u.roles.join(', ') : '',
        }
      }

      const formatPatient = (id: any) => {
        if (!id) return null
        const p = patientMap.get(String(id))
        if (!p) return null
        return { patientId: String(p._id), name: p.name || '' }
      }

      const data = (tasks as any[]).map((t) => {
        const plain = typeof t.toObject === 'function' ? t.toObject() : t
        const assignedUser = formatUser(plain.assignToUserId)
        const createdByUser = formatUser(plain.createdBy)
        const patient = formatPatient(plain.patientId)
        return {
          ...plain,
          assignedTo: assignedUser?.name || '',
          assignedToRole: assignedUser?.role || plain.assignedRole || '',
          assignedUser,
          createdBy: createdByUser?.name || '',
          createdByRole: createdByUser?.role || '',
          createdByUser,
          patientName: patient?.name || '',
        }
      })
      return { data, total, skip, limit: limit ?? data.length }
    } catch (error: any) {
      loggerProvider.logger.error('getTasks_Error', { error: error.message, stack: error.stack, query })
      throw error
    }
  }

  @Transactional
  async scheduleCall(
    scheduleCallDto: ScheduleCallDto,
    userProfile: UserProfile,
    options: { session?: any } = {},
  ): Promise<{ message: string }> {
    try {
      const result = await this.saveTasks(
        {
          leadId: scheduleCallDto.leadId,
          dueDate: TimezoneUtil.parseAPIDate(scheduleCallDto.callDate),
          orgId: userProfile.orgId,
          description: scheduleCallDto.description,
          status: AppointmentStatus.PENDING,
          createdBy: userProfile.userId,
          updatedBy: userProfile.userId,
          createdAt: TimezoneUtil.nowUTC(),
          updatedAt: TimezoneUtil.nowUTC(),
          title: scheduleCallDto.appointmentType,
          assignToUserId: scheduleCallDto.assignToUserId,
          priority: 1,
          category: scheduleCallDto.appointmentType,
        },
        options,
      )
      let description = `call scheduled at ${new Date(scheduleCallDto.callDate).toISOString()} with lead`
      const activity = {
        activityType: ActivityType.TASK,
        activityTime: TimezoneUtil.nowUTC(),
        source: 'system',
        taskId: result.taskId,
        title: 'Call Scheduled',
        description,
        duration: 0,
        result: 'Scheduled',
        nextAction: 'Follow up as needed',
        leadId: scheduleCallDto.leadId,
      } as AddActivityDto
      await ActivityService.Instance.addActivity(activity, userProfile, options)
      return { message: Messages.SUCCESS.CALL_SCHEDULED }
    } catch (error: any) {
      loggerProvider.logger.error('scheduleCall_Error', {
        error: error.message,
        stack: error.stack,
        leadId: scheduleCallDto.leadId,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  async updateStatus(taskId: string, status: string, userId: UUIDTypes, orgId: string): Promise<{ message: string; data: any }> {
    try {
      const before = await this.taskRepository.findById(taskId)
      if (status === TaskStatus.COMPLETED && before && (before as any).status !== TaskStatus.COMPLETED) {
        this.assertFormSubmittedIfRequired(before)
      }
      const updateData: any = {
        status,
        updatedBy: toObjectId(userId),
      }
      if (status === TaskStatus.COMPLETED) {
        updateData.completedDate = new Date()
      }
      await this.taskRepository.updateTask(
        { _id: toObjectId(taskId), orgId: toObjectId(orgId) },
        updateData,
      )
      const updated = await this.taskRepository.findById(taskId)
      if (!updated) throw notFoundData('Task not found')
      const justCompleted = !!before && (before as any).status !== status && status === TaskStatus.COMPLETED
      if (before && (before as any).status !== status) {
        await TaskHistoryService.Instance.record({
          taskId,
          orgId,
          userId,
          action: TaskHistoryAction.STATUS_CHANGED,
          changedFields: ['status'],
          oldValues: { status: (before as any).status },
          newValues: { status },
        })
      }
      if (justCompleted) {
        await this.spawnReviewTaskIfNeeded(taskId, String(userId), orgId)
      }
      try {
        await syncTimelineStatusForTask(taskId, String(userId), orgId)
      } catch (syncErr: any) {
        loggerProvider.logger.warn('updateStatus_TimelineSyncFailed', { taskId, error: syncErr.message })
      }
      return { message: 'Task status updated', data: updated }
    } catch (error: any) {
      loggerProvider.logger.error('updateStatus_Error', { error: error.message, stack: error.stack, taskId })
      throw error
    }
  }

  // Generic partial update for editable task fields. Records one history row per
  // changed field (ASSIGNEE_CHANGED / DESCRIPTION_CHANGED / ...), so the timeline
  // can render "<User> changed assignee from A → B" for each edit.
  async updateTask(
    taskId: string,
    update: Partial<Pick<ITask, 'title' | 'description' | 'assignToUserId' | 'priority' | 'category' | 'dueDate' | 'informPatient' | 'visibility'>>,
    userId: UUIDTypes,
    orgId: string,
  ): Promise<{ message: string; data: any }> {
    try {
      const before = await this.taskRepository.findById(taskId)
      if (!before) throw notFoundData('Task not found')

      const setFields: any = { updatedBy: toObjectId(userId) }
      if (update.title !== undefined) setFields.title = update.title
      if (update.description !== undefined) setFields.description = update.description
      if (update.assignToUserId !== undefined) setFields.assignToUserId = toObjectId(update.assignToUserId as any)
      if (update.priority !== undefined) setFields.priority = update.priority
      if (update.category !== undefined) setFields.category = update.category
      if (update.dueDate !== undefined) setFields.dueDate = new Date(update.dueDate as any)
      if (update.informPatient !== undefined) setFields.informPatient = update.informPatient
      if (update.visibility !== undefined) setFields.visibility = update.visibility

      await this.taskRepository.updateTask(
        { _id: toObjectId(taskId), orgId: toObjectId(orgId) },
        setFields,
      )
      const updated = await this.taskRepository.findById(taskId)

      // Emit one history row per meaningful field change (mirrors Jira-style activity log).
      const fieldActionMap: Record<string, TaskHistoryAction> = {
        title: TaskHistoryAction.TITLE_CHANGED,
        description: TaskHistoryAction.DESCRIPTION_CHANGED,
        assignToUserId: TaskHistoryAction.ASSIGNEE_CHANGED,
        priority: TaskHistoryAction.PRIORITY_CHANGED,
        category: TaskHistoryAction.CATEGORY_CHANGED,
        dueDate: TaskHistoryAction.DUE_DATE_CHANGED,
      }
      for (const field of Object.keys(fieldActionMap)) {
        if (!(field in update)) continue
        const prev = (before as any)[field]
        const next = (update as any)[field]
        const normPrev = prev instanceof Date ? prev.toISOString() : String(prev ?? '')
        const normNext = next instanceof Date ? new Date(next).toISOString() : String(next ?? '')
        if (normPrev === normNext) continue
        await TaskHistoryService.Instance.record({
          taskId,
          orgId,
          userId,
          action: fieldActionMap[field],
          changedFields: [field],
          oldValues: { [field]: prev ?? null },
          newValues: { [field]: next ?? null },
        })
      }

      return { message: 'Task updated', data: updated }
    } catch (error: any) {
      loggerProvider.logger.error('updateTask_Error', { error: error.message, stack: error.stack, taskId })
      throw error
    }
  }

  async deleteTask(taskId: string, userId: UUIDTypes, orgId: string): Promise<{ message: string }> {
    try {
      await this.taskRepository.updateTask(
        { _id: toObjectId(taskId), orgId: toObjectId(orgId) },
        { isDelete: true, updatedBy: toObjectId(userId) } as any,
      )
      await TaskHistoryService.Instance.record({
        taskId,
        orgId,
        userId,
        action: TaskHistoryAction.DELETED,
        description: 'Task deleted',
      })
      // Deleting the last open task should also auto-close the parent timeline row.
      try {
        await syncTimelineStatusForTask(taskId, String(userId), orgId)
      } catch (syncErr: any) {
        loggerProvider.logger.warn('deleteTask_TimelineSyncFailed', { taskId, error: syncErr.message })
      }
      return { message: 'Task deleted successfully' }
    } catch (error: any) {
      loggerProvider.logger.error('deleteTask_Error', { error: error.message, stack: error.stack, taskId })
      throw error
    }
  }

  async addSubtask(taskId: string, title: string, userId: UUIDTypes, orgId: string): Promise<{ message: string; data: any }> {
    try {
      const task = await Task.findOneAndUpdate(
        { _id: toObjectId(taskId), orgId: toObjectId(orgId) },
        {
          $push: { subtasks: { subtaskId: new Types.ObjectId(), title, completed: false } },
          $set: { updatedBy: toObjectId(userId) },
        },
        { new: true },
      )
      if (!task) throw notFoundData('Task not found')
      return { message: 'Subtask added', data: task }
    } catch (error: any) {
      loggerProvider.logger.error('addSubtask_Error', { error: error.message, stack: error.stack, taskId })
      throw error
    }
  }

  async updateSubtask(taskId: string, subtaskId: string, data: { title?: string; completed?: boolean }, userId: UUIDTypes, orgId: string): Promise<{ message: string; data: any }> {
    try {
      const setFields: any = { updatedBy: toObjectId(userId) }
      if (data.title !== undefined) setFields['subtasks.$.title'] = data.title
      if (data.completed !== undefined) {
        setFields['subtasks.$.completed'] = data.completed
        if (data.completed) setFields['subtasks.$.completedAt'] = new Date()
      }

      const task = await Task.findOneAndUpdate(
        { _id: toObjectId(taskId), orgId: toObjectId(orgId), 'subtasks.subtaskId': toObjectId(subtaskId) },
        { $set: setFields },
        { new: true },
      )
      if (!task) throw notFoundData('Task or subtask not found')
      return { message: 'Subtask updated', data: task }
    } catch (error: any) {
      loggerProvider.logger.error('updateSubtask_Error', { error: error.message, stack: error.stack, taskId, subtaskId })
      throw error
    }
  }

  async submitTaskForm(taskId: string, formData: Record<string, any>, userProfile: UserProfile): Promise<{ message: string; data: any }> {
    try {
      const task = await Task.findOne({ _id: toObjectId(taskId), orgId: toObjectId(userProfile.orgId) })
      if (!task) throw notFoundData('Task not found')
      if (!task.formConfig?.enabled) throw new Error('This task does not have a form configuration')

      // Validate form data
      const formValidation = FormValidationService.Instance
      const validationResult = formValidation.validate(formData, task.formConfig.fields)
      if (!validationResult.valid) {
        const message = validationResult.errors.map(e => e.message).join('; ') || 'Form validation failed'
        throw badRequest(message)
      }

      // Save form data to task. formData is a Mongoose Mixed type, so we MUST
      // call markModified() — otherwise Mongoose silently drops the assignment
      // and the form data never persists (and the task stays "not completed").
      const prevStatus = task.status
      task.formData = formData
      task.markModified('formData')
      task.formCompletedAt = new Date()
      task.formCompletedBy = toObjectId(userProfile.userId) as any
      task.status = TaskStatus.COMPLETED
      task.completedDate = new Date()
      task.updatedBy = toObjectId(userProfile.userId) as any
      await task.save()

      await TaskHistoryService.Instance.record({
        taskId: String(task._id),
        orgId: String(userProfile.orgId),
        userId: userProfile.userId,
        action: TaskHistoryAction.FORM_SUBMITTED,
        changedFields: prevStatus !== TaskStatus.COMPLETED ? ['formData', 'status'] : ['formData'],
        oldValues: prevStatus !== TaskStatus.COMPLETED ? { status: prevStatus } : undefined,
        newValues: prevStatus !== TaskStatus.COMPLETED ? { status: TaskStatus.COMPLETED } : undefined,
        description: 'Form submitted',
      })

      // Spawn the doctor's review task if the original transitioned to COMPLETED and carries
      // a reviewerDoctorId. Helper is idempotent + no-throw, so a missing reviewer doesn't
      // break form submission.
      if (prevStatus !== TaskStatus.COMPLETED) {
        await this.spawnReviewTaskIfNeeded(String(task._id), String(userProfile.userId), String(userProfile.orgId))
      }

      // Persist the answer rows to the form_responses collection. Replaces the
      // old saveTo-driven Patient `updateOne` write-through. Each filled field
      // becomes one row keyed by the field's opaque `fieldKey`, so renaming
      // `field.name` later doesn't orphan history and the patient-doc schema
      // stays out of the form builder. See FormResponseService for details.
      if (task.patientId && (task as any).formId) {
        const rows = FormResponseService.Instance.buildRows({
          orgId: String(userProfile.orgId),
          patientId: String(task.patientId),
          formId: String((task as any).formId),
          taskId: String(task._id),
          submittedBy: String(userProfile.userId),
          formData,
          fields: task.formConfig.fields,
        })
        await FormResponseService.Instance.insertSubmission(rows)
      }

      // Auto-complete sibling tasks for the same patient that share the same formId
      // This way, if the same form is attached to multiple tasks (default + prereq),
      // filling it once completes all of them.
      let siblingsCompleted = 0
      if (task.patientId && (task as any).formId) {
        const siblings = await Task.find({
          _id: { $ne: task._id },
          patientId: task.patientId,
          orgId: toObjectId(userProfile.orgId),
          formId: (task as any).formId,
          status: { $ne: TaskStatus.COMPLETED },
          isDelete: false,
        })
        for (const sib of siblings) {
          const sibPrevStatus = sib.status
          sib.formData = formData
          sib.markModified('formData')
          sib.formCompletedAt = new Date()
          sib.formCompletedBy = toObjectId(userProfile.userId) as any
          sib.status = TaskStatus.COMPLETED
          sib.completedDate = new Date()
          sib.updatedBy = toObjectId(userProfile.userId) as any
          await sib.save()
          await TaskHistoryService.Instance.record({
            taskId: String(sib._id),
            orgId: String(userProfile.orgId),
            userId: userProfile.userId,
            action: TaskHistoryAction.FORM_SUBMITTED,
            changedFields: ['formData', 'status'],
            oldValues: { status: sibPrevStatus },
            newValues: { status: TaskStatus.COMPLETED },
            description: 'Form auto-completed via sibling task',
          })
          // Each sibling that just transitioned may itself carry a reviewerDoctorId — spawn
          // independently so different sibling tasks can have different reviewers.
          await this.spawnReviewTaskIfNeeded(String(sib._id), String(userProfile.userId), String(userProfile.orgId))
          siblingsCompleted++
        }
      }

      return {
        message: siblingsCompleted > 0
          ? `Form submitted successfully (${siblingsCompleted + 1} task${siblingsCompleted > 0 ? 's' : ''} marked complete)`
          : 'Form submitted successfully',
        // Return a plain object — returning the raw Mongoose document trips
        // class-transformer's instanceToPlain on the Mixed-type internals.
        data: task.toObject(),
      }
    } catch (error: any) {
      loggerProvider.logger.error('submitTaskForm_Error', { error: error.message, stack: error.stack, taskId })
      throw error
    }
  }

  /**
   * Atomically returns the next sequential task number for an organization.
   * Uses Redis as the source of truth, falls back to scanning the DB on first call.
   */
  async getNextTaskNumber(orgId: string): Promise<number> {
    try {
      const redis = RedisService.Instance
      const key = `seq:${orgId}:task`
      const incremented = await (redis as any).incr?.(key)
      if (typeof incremented === 'number' && incremented > 0) {
        // If the counter was just initialized (starts at 1) but DB has more tasks,
        // bump the counter to max(db) + 1.
        if (incremented === 1) {
          const lastTasks = await Task.find({ orgId: toObjectId(orgId) })
            .sort({ taskNumber: -1 })
            .limit(1)
            .select({ taskNumber: 1 })
            .lean()
          const lastNumber = lastTasks.length > 0 ? ((lastTasks[0] as any).taskNumber || 0) : 0
          if (lastNumber > 0) {
            const next = lastNumber + 1
            await (redis as any).set?.(key, String(next))
            return next
          }
        }
        return incremented
      }
      // Redis unavailable - fall back to DB scan
      const lastTasks = await Task.find({ orgId: toObjectId(orgId) })
        .sort({ taskNumber: -1 })
        .limit(1)
        .select({ taskNumber: 1 })
        .lean()
      const lastNumber = lastTasks.length > 0 ? ((lastTasks[0] as any).taskNumber || 0) : 0
      return lastNumber + 1
    } catch (error: any) {
      loggerProvider.logger.error('getNextTaskNumber_Error', { error: error.message, orgId })
      return Date.now() // last-resort uniqueness
    }
  }

  async getTaskHistory(
    taskId: string,
    orgId: string,
    opts: { skip?: number; limit?: number } = {},
  ): Promise<{ data: any[]; total: number; skip: number; limit: number }> {
    try {
      const { data: entries, total, skip, limit } = await TaskHistoryService.Instance.list(taskId, orgId, opts)
      const data = (entries as any[]).map((e) => ({
        ...e,
        createdByName: e?.creator?.userName || e?.creator?.email || '',
      }))
      return { data, total, skip, limit }
    } catch (error: any) {
      loggerProvider.logger.error('getTaskHistory_Error', { error: error.message, stack: error.stack, taskId })
      throw error
    }
  }

  async getTaskWithForm(taskId: string, userProfile: UserProfile): Promise<{ data: any; parent?: any }> {
    try {
      const task = await Task.findOne({ _id: toObjectId(taskId), orgId: toObjectId(userProfile.orgId), isDelete: false })
      if (!task) throw notFoundData('Task not found')

      // Review-task hydration: when this task is a spawned "Review Reports" follow-up
      // (carries parentTaskId), eagerly include the original task's form data + uploaded
      // reports so the doctor's review UI can render everything in a single request.
      // `parent` is added at the top level (sibling to `data`) so existing callers reading
      // `response.data` continue to see the task directly — no shape change for them.
      if ((task as any).parentTaskId) {
        const parentDoc = await Task.findOne({
          _id: (task as any).parentTaskId,
          orgId: toObjectId(userProfile.orgId),
          isDelete: false,
        }).lean()
        if (parentDoc) {
          // Reports linked to the parent via Report.taskId — populated here so the FE
          // doesn't need a second round-trip per review task.
          const parentReports = await Report.find({
            taskId: parentDoc._id,
            orgId: toObjectId(userProfile.orgId),
            isDelete: false,
          })
            .sort({ createdAt: -1 })
            .lean()
          return { data: task, parent: { task: parentDoc, reports: parentReports } }
        }
      }

      // Form-config hydration: tasks store a snapshot of `formConfig` at creation
      // time. If the admin edits the org form afterwards (adds/removes fields,
      // renames the title), pending tasks would still render the stale snapshot.
      // For pending tasks we look up the latest org form by `formId` and override
      // the snapshot. Completed tasks keep their snapshot so the saved formData
      // renders against the schema it was actually filled with.
      const taskObj = (task as any).toObject ? (task as any).toObject() : task
      const isCompleted = String(taskObj.status || '').toUpperCase() === 'COMPLETED'
      if (!isCompleted && taskObj.formId) {
        const masterData: any = await this.orgMasterDataRepo.getOrganizationMasterData({
          orgId: toObjectId(userProfile.orgId),
        })
        const orgForms: any[] = (masterData?.organizationForms as any[]) || []
        const liveForm = orgForms.find((f) => f?.id === taskObj.formId && f?.isActive !== false)
        if (liveForm) {
          taskObj.formConfig = {
            enabled: taskObj.formConfig?.enabled !== false,
            formTitle: liveForm.formTitle || liveForm.name,
            formSubtitle: liveForm.formSubtitle,
            fields: liveForm.fields || [],
          }
        }
      }
      return { data: taskObj }
    } catch (error: any) {
      loggerProvider.logger.error('getTaskWithForm_Error', { error: error.message, stack: error.stack, taskId })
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
