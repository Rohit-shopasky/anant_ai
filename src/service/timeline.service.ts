import { isNil, badRequest, notFoundData, syncTimelineStatusForTask } from '../utils'
import { LoggerProvider } from '../provider/logger.provider'
import {
  MongoTimelineEventRepository,
  MongoTaskRepository,
  Task as TaskModel,
  toObjectId,
} from '@anantai/common'
import { UserProfile } from '../typings'
import { Transactional } from '@anantai/common'

const loggerProvider = LoggerProvider.Instance

export class TimelineService {
  private static instance: TimelineService

  private readonly eventRepo: MongoTimelineEventRepository
  // After timeline_tasks → tasks AND timeline_subtasks → Task.subtasks (embedded) consolidations,
  // every timeline-attached row lives in the canonical Task collection. Subtasks are now mutated
  // directly on the embedded array via TaskModel (the mongoose model) so we can use $push / $set
  // with positional operators where helpful.
  private readonly taskRepo: MongoTaskRepository

  constructor() {
    this.eventRepo = new MongoTimelineEventRepository()
    this.taskRepo = new MongoTaskRepository()
  }

  public static get Instance(): TimelineService {
    if (isNil(this.instance)) this.instance = new this()
    return this.instance
  }

  /**
   * Generate timeline from provided phases.
   * Each phase should have: { key, title, order, tasks: [{ title, role, autoComplete, subtasks }] }
   * Wrapped in a Mongoose transaction.
   */
  @Transactional
  async generateTimeline(
    treatmentPlanId: string,
    phases: any[],
    userProfile: UserProfile
  ) {
    if (!phases || phases.length === 0) {
      loggerProvider.logger.error('generateTimeline_NoPhases', { treatmentPlanId })
      throw badRequest('No phases provided for timeline generation')
    }

    const createdEvents: any[] = []

    for (const stage of phases) {
      const event = await this.eventRepo.saveTimelineEvent({
        treatmentPlanId: toObjectId(treatmentPlanId),
        orgId: toObjectId(userProfile.orgId),
        stageKey: stage.key || stage.phase || `stage_${stage.order || 0}`,
        title: stage.title || stage.name || 'Untitled Stage',
        order: stage.order || 0,
        status: 'PENDING',
        isDelete: false,
        createdBy: toObjectId(userProfile.userId),
        updatedBy: toObjectId(userProfile.userId),
      } as any)

      const createdTasks: any[] = []
      const tasks = stage.tasks || []

      for (const task of tasks) {
        // Field translations from old timeline_task shape:
        //   eventId → timelineId. assignToUserId is required by Task schema, default to creator.
        const createdTask = await this.taskRepo.saveTask({
          timelineId: event._id,
          orgId: toObjectId(userProfile.orgId),
          title: task.title || 'Untitled Task',
          assignedRole: task.role || task.assigneeRole || 'COORDINATOR',
          assignToUserId: toObjectId(userProfile.userId),
          status: task.autoComplete ? 'COMPLETED' : 'PENDING',
          isDelete: false,
          createdBy: toObjectId(userProfile.userId),
          updatedBy: toObjectId(userProfile.userId),
        } as any)

        // Subtasks are embedded on the parent Task now. Build the array up-front and persist via
        // a single update on the freshly-saved task — saves a round-trip per subtask vs. iterating.
        const subtasksInput = task.subtasks || task.subTasks || []
        const subtasksArray = subtasksInput.map((sub: any) => ({
          title: sub.title || 'Untitled Subtask',
          completed: false,
          status: 'PENDING',
        }))
        if (subtasksArray.length > 0) {
          await this.taskRepo.updateTask(
            { _id: createdTask._id },
            { subtasks: subtasksArray, updatedBy: toObjectId(userProfile.userId) } as any,
          )
        }

        createdTasks.push({ ...createdTask, subtasks: subtasksArray })
      }

      createdEvents.push({ ...event, tasks: createdTasks })
    }

    loggerProvider.logger.info('generateTimeline_Success', { treatmentPlanId, eventsCreated: createdEvents.length })
    return createdEvents
  }

  /**
   * Get hierarchical timeline for a treatment cycle.
   * Returns: events -> tasks -> subtasks
   */
  async getTimeline(cycleId: string, orgId: string) {
    try {
      const events = await this.eventRepo.getTimelineEvents(
        { cycleId: toObjectId(cycleId), orgId: toObjectId(orgId), isDelete: false },
        { sort: { order: 1 } }
      )

      const result: any[] = []

      // Subtasks are embedded on Task — spread the existing array; no separate collection lookup.
      for (const event of events) {
        const tasks = await this.taskRepo.getTasks(
          { timelineId: toObjectId(event._id), isDelete: false },
          { sort: { createdAt: 1 } }
        )
        const tasksWithSubtasks = (tasks as any[]).map(t => ({
          ...t,
          subtasks: Array.isArray((t as any).subtasks) ? (t as any).subtasks : [],
        }))
        result.push({ ...event, tasks: tasksWithSubtasks })
      }

      return result
    } catch (error: any) {
      loggerProvider.logger.error('getTimeline_Error', { error: error.message, stack: error.stack })
      throw error
    }
  }

  /**
   * Get timeline by treatment plan ID.
   * Fetches plan-level events with their tasks and subtasks.
   */
  async getTimelineByPlan(treatmentPlanId: string, orgId: string) {
    try {
      const planEvents = await this.eventRepo.getTimelineEvents(
        { treatmentPlanId: toObjectId(treatmentPlanId), orgId: toObjectId(orgId), isDelete: false },
        { sort: { order: 1 } }
      )

      const planTimeline: any[] = []

      for (const event of planEvents) {
        const tasks = await this.taskRepo.getTasks(
          { timelineId: toObjectId(event._id), isDelete: false },
          { sort: { createdAt: 1 } }
        )
        const tasksWithSubtasks = (tasks as any[]).map(t => ({
          ...t,
          subtasks: Array.isArray((t as any).subtasks) ? (t as any).subtasks : [],
        }))
        planTimeline.push({ ...event, tasks: tasksWithSubtasks })
      }

      return { planTimeline }
    } catch (error: any) {
      loggerProvider.logger.error('getTimelineByPlan_Error', { error: error.message, stack: error.stack })
      throw error
    }
  }

  /**
   * Update timeline event status.
   */
  async updateEventStatus(eventId: string, status: string, userProfile: UserProfile) {
    try {
      const event = await this.eventRepo.getTimelineEvent({
        _id: toObjectId(eventId),
        orgId: toObjectId(userProfile.orgId),
        isDelete: false,
      })
      if (!event) {
        loggerProvider.logger.error('updateEventStatus_EventNotFound', { eventId, orgId: userProfile.orgId })
        throw notFoundData('Timeline event not found')
      }

      await this.eventRepo.updateTimelineEvent(
        { _id: toObjectId(eventId) },
        { status, updatedBy: toObjectId(userProfile.userId) } as any
      )

      return { message: 'Event status updated successfully' }
    } catch (error: any) {
      loggerProvider.logger.error('updateEventStatus_Error', { error: error.message, stack: error.stack })
      throw error
    }
  }

  /**
   * Update timeline task status.
   */
  async updateTaskStatus(taskId: string, status: string, userProfile: UserProfile) {
    try {
      const task = await this.taskRepo.getTask({
        _id: toObjectId(taskId),
        orgId: toObjectId(userProfile.orgId),
        isDelete: false,
      } as any)
      if (!task) {
        loggerProvider.logger.error('updateTaskStatus_TaskNotFound', { taskId, orgId: userProfile.orgId })
        throw notFoundData('Timeline task not found')
      }

      await this.taskRepo.updateTask(
        { _id: toObjectId(taskId) },
        { status, updatedBy: toObjectId(userProfile.userId) } as any,
      )

      // Shared helper: flips parent timeline row to COMPLETED when every task is
      // terminal (COMPLETED or CANCELLED), and back to IN_PROGRESS if a task
      // gets re-opened. Treats CANCELLED rows as user-locked.
      try {
        await syncTimelineStatusForTask(taskId, String(userProfile.userId), String(userProfile.orgId))
      } catch (syncErr: any) {
        loggerProvider.logger.warn('updateTaskStatus_TimelineSyncFailed', { taskId, error: syncErr.message })
      }

      return { message: 'Task status updated successfully' }
    } catch (error: any) {
      loggerProvider.logger.error('updateTaskStatus_Error', { error: error.message, stack: error.stack })
      throw error
    }
  }

  /**
   * Update timeline subtask status. Subtasks now live on the parent Task's embedded `subtasks`
   * array (post timeline_subtasks consolidation), so we find the parent Task by the array element
   * and mutate it in place.
   */
  async updateSubtaskStatus(subtaskId: string, status: string, userProfile: UserProfile) {
    try {
      // Locate the parent Task whose subtasks contain this subtaskId. orgId scopes access so
      // a clinician can't poke at another org's subtasks.
      const parent: any = await TaskModel.findOne({
        'subtasks.subtaskId': toObjectId(subtaskId),
        orgId: toObjectId(userProfile.orgId),
        isDelete: false,
      } as any).lean()
      if (!parent) {
        loggerProvider.logger.error('updateSubtaskStatus_SubtaskNotFound', { subtaskId, orgId: userProfile.orgId })
        throw notFoundData('Timeline subtask not found')
      }

      // Update the matching subtask element via positional `$` operator. Keep the legacy
      // `completed` boolean in sync with the new `status` so older readers stay correct.
      const completedNow = status === 'COMPLETED'
      await TaskModel.updateOne(
        { _id: parent._id, 'subtasks.subtaskId': toObjectId(subtaskId) } as any,
        {
          $set: {
            'subtasks.$.status': status,
            'subtasks.$.completed': completedNow,
            ...(completedNow ? { 'subtasks.$.completedAt': new Date(), 'subtasks.$.completedBy': toObjectId(userProfile.userId) } : {}),
            updatedBy: toObjectId(userProfile.userId),
          },
        } as any,
      )

      // Auto-complete the parent task when every embedded subtask is now COMPLETED.
      if (completedNow) {
        const refreshed: any = await TaskModel.findById(parent._id).lean()
        const others = (refreshed?.subtasks || []).filter((s: any) => String(s.subtaskId) !== String(subtaskId))
        const allDone = others.every((s: any) => s.status === 'COMPLETED' || s.completed === true)
        if (allDone) {
          await this.taskRepo.updateTask(
            { _id: parent._id },
            { status: 'COMPLETED', updatedBy: toObjectId(userProfile.userId) } as any,
          )
        }
      }

      return { message: 'Subtask status updated successfully' }
    } catch (error: any) {
      loggerProvider.logger.error('updateSubtaskStatus_Error', { error: error.message, stack: error.stack })
      throw error
    }
  }
}
