import { Queue, Worker, Job, QueueEvents, ConnectionOptions } from 'bullmq'
import { RedisService } from './redis.service'
import { LoggerProvider } from '../provider/logger.provider'
import { isNil } from '../utils'
import { ReplyInterface, QueueConfig } from '../typings'
import { redisConfig, queueConfig, envConfig } from '../config'

const loggerProvider = LoggerProvider.Instance

/**
 * QueueService - Singleton service for managing dynamic user-based queues
 * Ensures that only one agent request is processed per user at a time
 */
export class QueueService {
  private static instance: QueueService
  private readonly logger = loggerProvider.logger
  private readonly queues: Map<string, Queue> = new Map()
  private readonly workers: Map<string, Worker> = new Map()
  private readonly queueEvents: Map<string, QueueEvents> = new Map()
  private readonly redisConnection: ConnectionOptions
  private readonly queuePrefix: string
  private readonly defaultConfig: QueueConfig = {
    concurrency: queueConfig.concurrency,
    maxRetries: queueConfig.maxRetries,
    retryDelay: queueConfig.retryDelay,
    removeOnComplete: queueConfig.removeOnComplete,
    removeOnFail: queueConfig.removeOnFail,
  }

  private constructor() {
    // Initialize RedisService to ensure connection
    RedisService.Instance

    // Set queue prefix based on environment (same pattern as RedisService)
    this.queuePrefix = `anantai-${envConfig.redisPriFix}-`

    this.redisConnection = this.createRedisConnection()
    this.logger.info('QueueService initialized', this.queuePrefix)
  }

  /**
   * Create Redis connection configuration for BullMQ
   */
  private createRedisConnection(): ConnectionOptions {
    try {
      return {
        host: redisConfig.host,
        port: redisConfig.port,
        password: redisConfig.password,
        db: redisConfig.db,
        maxRetriesPerRequest: null,
        enableReadyCheck: false,
      }
    } catch (error: any) {
      loggerProvider.logger.error('createRedisConnection_Error', { error: error.message, stack: error.stack })
      throw error
    }
  }

  /**
   * Get or create a shared queue for a specific job type
   * We use a single queue per job type with user-based concurrency control
   */
  private getOrCreateQueue(jobType: 'webhook' | 'agent' | 'sop-document'): Queue {
    try {
      const queueName = `${this.queuePrefix}queue-${jobType}` // Single queue per job type with environment prefix

      if (!this.queues.has(queueName)) {
        const queue = new Queue(queueName, {
          connection: this.redisConnection,
          defaultJobOptions: {
            attempts: this.defaultConfig.maxRetries,
            backoff: {
              type: 'exponential',
              delay: this.defaultConfig.retryDelay,
            },
            removeOnComplete: this.defaultConfig.removeOnComplete,
            removeOnFail: this.defaultConfig.removeOnFail,
          },
        })

        this.queues.set(queueName, queue)
        this.logger.info(`Queue created: ${queueName}`)

        // Setup queue events for monitoring
        this.setupQueueEvents(queueName)
      }

      return this.queues.get(queueName)!
    } catch (error: any) {
      loggerProvider.logger.error('getOrCreateQueue_Error', { error: error.message, stack: error.stack, jobType })
      throw error
    }
  }

  /**
   * Setup queue event listeners for monitoring
   */
  private setupQueueEvents(queueName: string): void {
    try {
      const queueEvents = new QueueEvents(queueName, {
        connection: this.redisConnection,
      })

      queueEvents.on('completed', ({ jobId }) => {
        this.logger.info(`Job completed in queue ${queueName}:`, { jobId })
      })

      queueEvents.on('failed', async ({ jobId, failedReason }) => {
        // Try to get job details to extract method name from error
        let failedMethod = 'Unknown'
        try {
          const queue = this.queues.get(queueName)
          if (queue) {
            const job = await queue.getJob(jobId)
            if (job && job.stacktrace && job.stacktrace.length > 0) {
              // Extract method name from the latest stacktrace
              const latestStack = job.stacktrace[0]
              const stackLines = latestStack.split('\n')
              const relevantLine = stackLines.find(
                line =>
                  line.includes('social.service') ||
                  line.includes('SocialService') ||
                  line.includes('queue.processor') ||
                  line.includes('at '),
              )
              if (relevantLine) {
                const methodMatch =
                  relevantLine.match(/at\s+(?:[\w.]+\.)?(\w+)\s*\(/) || relevantLine.match(/at\s+(\w+)\s/)
                if (methodMatch) {
                  failedMethod = methodMatch[1]
                }
              }
            }
          }
        } catch (error: any) {
          // Suppress error - just log with Unknown method
        }

        this.logger.error(`Job failed in queue ${queueName}:`, { jobId, failedMethod, failedReason })
      })

      queueEvents.on('progress', async ({ jobId, data }) => {
        // Only log progress at key milestones (20%, 50%, 100%)
        if (data === 20 || data === 50 || data === 100) {
          const queue = this.queues.get(queueName)
          if (queue) {
            try {
              const job = await queue.getJob(jobId)
              if (job) {
                const processedOn = job.processedOn || Date.now()
                const timestamp = job.timestamp || Date.now()
                const timeInQueue = processedOn - timestamp
                const processingTime = Date.now() - processedOn

                const progressData = {
                  jobId,
                  progress: data,
                  socialId: job.data.socialId,
                  trackingId: job.data.metadata?.trackingId || job.data.trackingId,
                  timeInQueue: `${timeInQueue}ms`,
                  processingTime: `${processingTime}ms`,
                }

                this.logger.info(`Job progress in queue ${queueName}:`, progressData)
              }
            } catch (error: any) {
              // Suppress error logging for progress events
            }
          }
        }
      })

      this.queueEvents.set(queueName, queueEvents)
    } catch (error: any) {
      loggerProvider.logger.error('setupQueueEvents_Error', { error: error.message, stack: error.stack, queueName })
      throw error
    }
  }

  /**
   * Get queue name for a specific job type
   */
  private getQueueName(jobType: 'webhook' | 'agent'): string {
    try {
      return `${this.queuePrefix}queue-${jobType}`
    } catch (error: any) {
      loggerProvider.logger.error('getQueueName_Error', { error: error.message, stack: error.stack, jobType })
      throw error
    }
  }

  /**
   * Add a webhook job to the shared queue
   * Jobs are processed with concurrency control via worker settings
   * Sequential processing per user is ensured by Redis locks in the processor
   */
  public async addWebhookJob(data: ReplyInterface): Promise<Job<ReplyInterface>> {
    try {
      const queue = this.getOrCreateQueue('webhook')
      const queueName = queue.name

      // Check queue status
      const waitingJobs = await queue.getWaiting()

      // Add timing information to metadata

      const enrichedData = {
        ...data,
      }

      this.logger.info(`Adding webhook job for user ${data.socialId}`, 'addWebhookJob', {
        queueName,
      })

      const job = await queue.add('process-webhook', enrichedData, {
        jobId: `webhook-${data.socialId}-${Date.now()}`, // Unique job ID
      })

      this.logger.successWithJson(`Webhook job added for user ${data.socialId}`, 'addWebhookJob', {
        jobId: job.id,
        trackingId: data?.trackingId,
        queuePosition: waitingJobs.length + 1,
      })

      return job
    } catch (error: any) {
      this.logger.errorWithJson(`Failed to add webhook job for user ${data.socialId}`, 'addWebhookJob', {
        socialId: data.socialId,
        trackingId: data?.trackingId,
        error,
      })
      throw error
    }
  }

  /**
   * Add SOP document parsing job to queue (processed in background worker)
   */
  public async addSOPDocumentJob(data: {
    treatmentTypeId: string
    text: string
    treatmentTypeName: string
    orgId: string
    userId: string
  }): Promise<Job> {
    try {
      const queue = this.getOrCreateQueue('sop-document')
      const job = await queue.add('process-sop-document', data, {
        jobId: `sop-doc-${data.treatmentTypeId}-${Date.now()}`,
        attempts: 2,
        backoff: { type: 'fixed', delay: 3000 },
      })
      this.logger.info(`SOP document job added`, 'addSOPDocumentJob', {
        jobId: job.id,
        treatmentTypeId: data.treatmentTypeId,
      })
      return job
    } catch (error: any) {
      this.logger.error('addSOPDocumentJob_Error', { error: error.message })
      throw error
    }
  }

  /**
   * Get SOP document job status by job ID
   */
  public async getSOPDocumentJobStatus(jobId: string): Promise<{
    status: string
    result?: any
    error?: string
    progress?: number
  }> {
    try {
      const queue = this.getOrCreateQueue('sop-document')
      const job = await queue.getJob(jobId)
      if (!job) return { status: 'not_found' }

      const state = await job.getState()
      return {
        status: state,
        result: job.returnvalue,
        error: job.failedReason,
        progress: job.progress as number,
      }
    } catch (error: any) {
      this.logger.error('getSOPDocumentJobStatus_Error', { error: error.message })
      throw error
    }
  }

  /**
   * Check if a user is currently being processed
   */
  public async isUserBeingProcessed(
    socialId: string,
    orgId: string,
    jobType: 'webhook' | 'agent' = 'webhook',
  ): Promise<boolean> {
    try {
      const queueName = this.getQueueName(jobType)
      const queue = this.queues.get(queueName)
      if (!queue) {
        return false
      }

      const activeJobs = await queue.getActive()
      // Check if any active job belongs to this user
      const userJobs = activeJobs.filter(job => job.data.socialId === socialId && job.data.orgId === orgId)
      return userJobs.length > 0
    } catch (error: any) {
      this.logger.error(`Failed to check if user ${socialId} is being processed:`, error)
      return false
    }
  }

  /**
   * Get queue status for a specific job type
   */
  public async getQueueStatus(jobType: 'webhook' | 'agent' = 'webhook'): Promise<{
    waiting: number
    active: number
    completed: number
    failed: number
    delayed: number
  }> {
    try {
      const queueName = this.getQueueName(jobType)
      const queue = this.queues.get(queueName)

      if (!queue) {
        return { waiting: 0, active: 0, completed: 0, failed: 0, delayed: 0 }
      }

      const [waiting, active, completed, failed, delayed] = await Promise.all([
        queue.getWaitingCount(),
        queue.getActiveCount(),
        queue.getCompletedCount(),
        queue.getFailedCount(),
        queue.getDelayedCount(),
      ])

      return { waiting, active, completed, failed, delayed }
    } catch (error: any) {
      this.logger.error(`Failed to get queue status for ${jobType}:`, error)
      throw error
    }
  }

  /**
   * Register a worker to process jobs from a shared queue
   *
   * How it works:
   * - Single queue per job type (webhook or agent)
   * - Concurrency controls parallel processing across ALL jobs
   * - Jobs are processed in FIFO order with concurrency control
   * - Sequential processing per user is ensured by Redis locks in the job processor
   */
  public registerWorker(jobType: 'process-webhook', processor: (job: Job) => Promise<any>, config?: QueueConfig): void {
    try {
      const workerName = `worker-${jobType}`
      if (this.workers.has(workerName)) {
        this.logger.info(`Worker ${workerName} already registered`)
        return
      }

      const mergedConfig = { ...this.defaultConfig, ...config }

      // Determine queue name based on job type with environment prefix
      const queueName =
        jobType === 'process-webhook' ? `${this.queuePrefix}queue-webhook` : `${this.queuePrefix}queue-agent`

      // Create a worker for the specific queue
      const worker = new Worker(
        queueName,
        async (job: Job) => {
          const { socialId } = job.data
          this.logger.info(`Processing ${jobType} job:`, { jobId: job.id, socialId, queueName: job.queueName })

          const result = await processor(job)
          this.logger.info(`Finished processing ${jobType} job:`, { jobId: job.id, socialId })
          return result
        },
        {
          connection: this.redisConnection,
          // Concurrency controls how many jobs can be processed in parallel across all users
          concurrency: mergedConfig.concurrency || 10,
        },
      )

      // Setup worker event listeners
      worker.on('completed', job => {
        this.logger.info(`Worker completed job:`, { jobId: job.id, jobName: job.name })
      })

      worker.on('failed', (job, err) => {
        // Extract method name from stack trace if possible
        let failedMethod = 'Unknown'
        if (err && err.stack) {
          const stackLines = err.stack.split('\n')
          // Look for the first stack line that contains our service methods
          const relevantLine = stackLines.find(
            line =>
              line.includes('social.service') ||
              line.includes('SocialService') ||
              line.includes('queue.processor') ||
              line.includes('at '),
          )
          if (relevantLine) {
            const methodMatch = relevantLine.match(/at\s+(?:[\w.]+\.)?(\w+)\s*\(/) || relevantLine.match(/at\s+(\w+)\s/)
            if (methodMatch) {
              failedMethod = methodMatch[1]
            }
          }
        }

        this.logger.error(`Worker failed job:`, {
          jobId: job?.id,
          jobName: job?.name,
          failedMethod,
          error: err.message,
        })
      })

      worker.on('error', err => {
        this.logger.error(`Worker error:`, { workerName, error: err.message })
      })

      worker.on('stalled', jobId => {
        this.logger.warn(`Job stalled:`, { jobId })
      })

      this.workers.set(workerName, worker)
      this.logger.info(`Worker registered: ${workerName} for queue: ${queueName}`)
    } catch (error: any) {
      loggerProvider.logger.error('registerWorker_Error', { error: error.message, stack: error.stack, jobType })
      throw error
    }
  }

  /**
   * Get all active queues
   */
  public getActiveQueues(): string[] {
    try {
      return Array.from(this.queues.keys())
    } catch (error: any) {
      loggerProvider.logger.error('getActiveQueues_Error', { error: error.message, stack: error.stack })
      throw error
    }
  }

  /**
   * Get worker status
   */
  public getWorkerStatus(): { name: string; isRunning: boolean }[] {
    try {
      return Array.from(this.workers.entries()).map(([name, worker]) => ({
        name,
        isRunning: worker.isRunning(),
      }))
    } catch (error: any) {
      loggerProvider.logger.error('getWorkerStatus_Error', { error: error.message, stack: error.stack })
      throw error
    }
  }

  /**
   * Pause a specific queue
   */
  public async pauseQueue(jobType: 'webhook' | 'agent'): Promise<void> {
    try {
      const queueName = this.getQueueName(jobType)
      const queue = this.queues.get(queueName)

      if (queue) {
        await queue.pause()
        this.logger.info(`Queue paused: ${queueName}`)
      }
    } catch (error: any) {
      this.logger.error(`Failed to pause queue ${jobType}:`, error)
      throw error
    }
  }

  /**
   * Resume a specific queue
   */
  public async resumeQueue(jobType: 'webhook' | 'agent'): Promise<void> {
    try {
      const queueName = this.getQueueName(jobType)
      const queue = this.queues.get(queueName)

      if (queue) {
        await queue.resume()
        this.logger.info(`Queue resumed: ${queueName}`)
      }
    } catch (error: any) {
      this.logger.error(`Failed to resume queue ${jobType}:`, error)
      throw error
    }
  }

  /**
   * Clean old jobs from a specific queue
   */
  public async cleanQueue(
    jobType: 'webhook' | 'agent',
    grace: number = 3600000, // 1 hour in milliseconds
    limit: number = 1000,
  ): Promise<void> {
    try {
      const queueName = this.getQueueName(jobType)
      const queue = this.queues.get(queueName)

      if (queue) {
        await Promise.all([queue.clean(grace, limit, 'completed'), queue.clean(grace, limit, 'failed')])
        this.logger.info(`Queue cleaned: ${queueName}`)
      }
    } catch (error: any) {
      this.logger.error(`Failed to clean queue ${jobType}:`, error)
      throw error
    }
  }

  /**
   * Gracefully close all queues and workers
   */
  public async closeAll(): Promise<void> {
    try {
      this.logger.info('Closing all queues and workers...')

      // Remove all event listeners before closing workers
      for (const worker of this.workers.values()) {
        worker.removeAllListeners()
      }
      await Promise.all(Array.from(this.workers.values()).map(worker => worker.close()))

      // Remove all event listeners before closing queue events
      for (const queueEvent of this.queueEvents.values()) {
        queueEvent.removeAllListeners()
      }
      await Promise.all(Array.from(this.queueEvents.values()).map(queueEvent => queueEvent.close()))

      // Close all queues
      await Promise.all(Array.from(this.queues.values()).map(queue => queue.close()))

      this.queues.clear()
      this.workers.clear()
      this.queueEvents.clear()

      this.logger.info('All queues and workers closed successfully')
    } catch (error: any) {
      this.logger.error('Error closing queues and workers:', error)
      throw error
    }
  }

  /**
   * Get singleton instance
   */
  public static get Instance(): QueueService {
    try {
      if (isNil(this.instance)) {
        this.instance = new this()
      }
      return this.instance
    } catch (error: any) {
      loggerProvider.logger.error('Instance_Error', { error: error.message, stack: error.stack })
      throw error
    }
  }
}
