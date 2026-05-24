import { UUIDTypes } from 'uuid'
import { MongoTaskHistoryRepository, toObjectId, TaskHistoryAction, ITaskHistory } from '@anantai/common'
import { LoggerProvider } from '../provider/logger.provider'
import { isNil } from '../utils'

const loggerProvider = LoggerProvider.Instance

type RecordArgs = {
  taskId: string
  orgId: string
  action: TaskHistoryAction
  userId: UUIDTypes
  changedFields?: string[]
  oldValues?: Record<string, any>
  newValues?: Record<string, any>
  description?: string
  session?: any
}

export class TaskHistoryService {
  private static instance: TaskHistoryService
  private readonly repo: MongoTaskHistoryRepository

  constructor() {
    this.repo = new MongoTaskHistoryRepository()
  }

  // Fire-and-forget style for callers: we never want an audit-log failure to
  // block the primary task mutation — log and swallow the error instead.
  async record(args: RecordArgs): Promise<void> {
    try {
      await this.repo.saveTaskHistory(
        {
          taskId: toObjectId(args.taskId) as any,
          orgId: toObjectId(args.orgId) as any,
          action: args.action,
          changedFields: args.changedFields,
          oldValues: args.oldValues,
          newValues: args.newValues,
          description: args.description,
          createdBy: toObjectId(args.userId) as any,
        },
        { session: args.session },
      )
    } catch (error: any) {
      loggerProvider.logger.error('taskHistory_record_Error', {
        error: error.message,
        stack: error.stack,
        taskId: args.taskId,
        action: args.action,
      })
    }
  }

  async list(
    taskId: string,
    orgId: string,
    opts: { skip?: number; limit?: number } = {},
  ): Promise<{ data: ITaskHistory[]; total: number; skip: number; limit: number }> {
    try {
      // Clamp to safe bounds. Default page size is 20; hard max 100 per page.
      const skip = Number.isFinite(Number(opts.skip)) ? Math.max(0, Number(opts.skip)) : 0
      const limit = Number.isFinite(Number(opts.limit))
        ? Math.max(1, Math.min(100, Number(opts.limit)))
        : 20
      const filter = { taskId: toObjectId(taskId), orgId: toObjectId(orgId) } as any
      const [data, total] = await Promise.all([
        this.repo.getTaskHistoryWithCreator(filter, { sort: { createdAt: -1 }, skip, limit }),
        this.repo.countDocuments(filter),
      ])
      return { data: data as any, total, skip, limit }
    } catch (error: any) {
      loggerProvider.logger.error('taskHistory_list_Error', {
        error: error.message,
        stack: error.stack,
        taskId,
      })
      throw error
    }
  }

  // Diff builder used by the generic updateTask path. Only returns keys whose
  // value actually changed (comparison is string-normalized for dates / ObjectIds).
  static diff(
    prev: Record<string, any>,
    next: Record<string, any>,
    fields: string[],
  ): { changedFields: string[]; oldValues: Record<string, any>; newValues: Record<string, any> } {
    const changedFields: string[] = []
    const oldValues: Record<string, any> = {}
    const newValues: Record<string, any> = {}
    for (const f of fields) {
      if (!(f in next)) continue
      const a = prev?.[f]
      const b = next[f]
      if (String(a ?? '') === String(b ?? '')) continue
      changedFields.push(f)
      oldValues[f] = a ?? null
      newValues[f] = b ?? null
    }
    return { changedFields, oldValues, newValues }
  }

  public static get Instance() {
    if (isNil(this.instance)) this.instance = new this()
    return this.instance
  }
}
