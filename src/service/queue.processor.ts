import { Job } from 'bullmq'
import { QueueService } from './queue.service'
import { SocialService } from './social.service'
import { LoggerProvider } from '../provider/logger.provider'
import { ReplyInterface } from '../typings'
import { queueConfig } from '../config'

const loggerProvider = LoggerProvider.Instance

/**
 * QueueProcessor - Handles processing of jobs from the queue
 */
export class QueueProcessor {
  private static instance: QueueProcessor
  private readonly queueService: QueueService
  private readonly socialService: SocialService
  private readonly logger = loggerProvider.logger

  private constructor() {
    this.queueService = QueueService.Instance
    this.socialService = SocialService.Instance
    if (queueConfig.enabled) {
      this.registerProcessors()
    }
  }

  /**
   * Register all queue processors
   */
  private registerProcessors(): void {
    if (queueConfig.useQueue) {
      this.queueService.registerWorker('process-webhook', this.processWebhookJob.bind(this), {
        concurrency: 10,
        maxRetries: 3,
        retryDelay: 5000,
      })
    }
  }

  /**
   * Process webhook job
   * This handles processing messages that were already saved to DB
   * The flow is: DB save → Queue → Process → Send to Agent → Reply to user
   */
  private async processWebhookJob(job: Job<ReplyInterface>): Promise<any> {
    const { socialId, trackingId, timestamp, orgId } = job.data
    // Use trackingId from metadata (passed from webhook processing)

    // Calculate queue wait time
    const queueWaitTime = Date.now() - new Date(timestamp).getTime()

    this.logger.info(`[${trackingId}] Processing job from queue`, {
      trackingId,
      jobId: job.id,
      socialId,
      orgId,
      queueWaitTime: `${queueWaitTime}ms`,
    })

    try {
      // Update job progress
      await job.updateProgress(10)
      this.logger.info(`[${trackingId}] Job progress: 10% - Starting processing`, { trackingId, jobId: job.id })

      await job.updateProgress(20)
      this.logger.info(`[${trackingId}] Job progress: 20% - Calling sendFinalResponse`, { trackingId, jobId: job.id })

      // CALL sendFinalResponse - this is the main method that handles everything
      // It will handle: welcome message, media validation, download, AI call, and response
      await this.socialService.sendFinalResponse(job.data)

      await job.updateProgress(90)
      this.logger.info(`[${trackingId}] Job progress: 90% - Response sent`, { trackingId, jobId: job.id })

      await job.updateProgress(100)
      this.logger.info(`[${trackingId}] Job completed successfully`, { trackingId, jobId: job.id, socialId, orgId })

      return {
        success: true,
        socialId,
        message: 'Message processed and response sent to user',
        trackingId,
      }
    } catch (error: any) {
      // Extract method name from stack trace if possible
      let failedMethod = 'Unknown'
      if (error instanceof Error && error.stack) {
        const stackLines = error.stack.split('\n')
        // Look for the first stack line that contains our service methods
        const relevantLine = stackLines.find(
          line => line.includes('social.service') || line.includes('SocialService') || line.includes('at '),
        )
        if (relevantLine) {
          const methodMatch = relevantLine.match(/at\s+(?:[\w.]+\.)?(\w+)\s*\(/) || relevantLine.match(/at\s+(\w+)\s/)
          if (methodMatch) {
            failedMethod = methodMatch[1]
          }
        }
      }

      this.logger.errorWithJson(`[${trackingId}] Error processing webhook job`, 'processWebhookJob', {
        trackingId,
        jobId: job.id,
        socialId,
        orgId,
        failedMethod,
        error: error instanceof Error ? error.message : error,
        stack: error instanceof Error ? error.stack : undefined,
      })

      throw error
    }
  }

  /**
   * Get singleton instance
   */
  public static get Instance(): QueueProcessor {
    if (!this.instance) {
      this.instance = new this()
    }
    return this.instance
  }

  /**
   * Initialize the processor (to be called on app startup)
   */
  public static initialize(): void {
    QueueProcessor.Instance
  }
}
