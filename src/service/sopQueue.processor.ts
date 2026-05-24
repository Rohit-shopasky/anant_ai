import { Job } from 'bullmq'
import { QueueService } from './queue.service'
import { SOPService } from './sop/sop.service'
import { LoggerProvider } from '../provider/logger.provider'
import { queueConfig } from '../config'
import { isNil } from '../utils'
import { SOPDocumentJobData } from '../typings'

const loggerProvider = LoggerProvider.Instance

export class SOPQueueProcessor {
  private static instance: SOPQueueProcessor
  private readonly queueService: QueueService
  private readonly sopService: SOPService

  private constructor() {
    this.queueService = QueueService.Instance
    this.sopService = SOPService.Instance
    this.registerProcessors()
  }

  public static initialize(): void {
    if (isNil(this.instance)) {
      this.instance = new this()
    }
  }

  public static get Instance(): SOPQueueProcessor {
    if (isNil(this.instance)) {
      this.instance = new this()
    }
    return this.instance
  }

  private registerProcessors(): void {
    if (queueConfig.useQueue) {
      this.queueService.registerWorker(
        'sop-document' as any,
        this.processSOPDocumentJob.bind(this),
        { concurrency: 2, maxRetries: 2, retryDelay: 5000 },
      )
      loggerProvider.logger.info('SOPQueueProcessor: registered sop-document worker')
    }
  }

  private async processSOPDocumentJob(job: Job<SOPDocumentJobData>): Promise<any> {
    const { treatmentTypeId, text, orgId, userId } = job.data

    loggerProvider.logger.info('processSOPDocumentJob_Start', {
      jobId: job.id,
      treatmentTypeId,
      textLength: text.length,
    })

    try {
      await job.updateProgress(10)

      // Build a minimal userProfile for the service
      const userProfile = { orgId, userId } as any

      // Run the full parse (validate + extract + save) in this worker thread
      const result = await this.sopService.parseDocumentAndCreateEvents(
        treatmentTypeId,
        text,
        userProfile,
      )

      await job.updateProgress(100)

      loggerProvider.logger.info('processSOPDocumentJob_Success', {
        jobId: job.id,
        treatmentTypeId,
        eventCount: result.eventCount,
        taskCount: result.taskCount,
      })

      return result
    } catch (error: any) {
      loggerProvider.logger.error('processSOPDocumentJob_Error', {
        jobId: job.id,
        treatmentTypeId,
        error: error.message,
      })
      throw error // BullMQ will retry based on config
    }
  }
}
