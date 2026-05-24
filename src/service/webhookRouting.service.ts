import { IWebhookRouting } from '../typings/mongoModel'
import { UserProfile } from '../typings'
import { isNil, badRequest, notFoundData } from '../utils'
import { MongoWebhookRoutingRepository, toObjectId } from '@anantai/common'
import { CreateWebhookRoutingDto, UpdateWebhookRoutingDto } from '../dto'
import { LoggerProvider } from '../provider/logger.provider'
import { RedisService } from './redis.service'

const loggerProvider = LoggerProvider.Instance

const REDIS_ROUTING_KEY = 'routing:all'
const REDIS_TTL_SECONDS = 60 * 60 * 24 // 24h — cache refreshed on every write

export interface WebhookRoutingLookup {
  mobileNumber: string
  appSecret: string
  routingUrl: string
}

export class WebhookRoutingService {
  private static instance: WebhookRoutingService
  private readonly webhookRoutingRepository: MongoWebhookRoutingRepository

  constructor() {
    this.webhookRoutingRepository = new MongoWebhookRoutingRepository()
  }

  async createWebhookRouting(
    data: CreateWebhookRoutingDto,
    userProfile: UserProfile
  ): Promise<IWebhookRouting> {
    try {
      const existing = await this.webhookRoutingRepository.getWebhookRouting({
        mobileNumber: data.mobileNumber,
        isDelete: false,
      })
      if (existing) {
        throw badRequest('Webhook routing for this mobile number already exists')
      }

      const saved = await this.webhookRoutingRepository.saveWebhookRouting({
        mobileNumber: data.mobileNumber,
        appSecret: data.appSecret,
        routingUrl: data.routingUrl,
        description: data.description,
        isActive: true,
        isDelete: false,
        createdBy: toObjectId(userProfile.userId),
        updatedBy: toObjectId(userProfile.userId),
      })

      console.log("saved",saved)

      await this.refreshRedisCache()
      return saved
    } catch (error: any) {
      loggerProvider.logger.error('createWebhookRouting_Error', {
        error: error.message,
        stack: error.stack,
        mobileNumber: data.mobileNumber,
      })
      throw error
    }
  }

  async getWebhookRoutings(): Promise<IWebhookRouting[]> {
    try {
      return await this.webhookRoutingRepository.getWebhookRoutings(
        { isDelete: false },
        { sort: { createdAt: -1 } }
      )
    } catch (error: any) {
      loggerProvider.logger.error('getWebhookRoutings_Error', {
        error: error.message,
        stack: error.stack,
      })
      throw error
    }
  }

  async updateWebhookRouting(
    id: string,
    data: UpdateWebhookRoutingDto,
    userProfile: UserProfile
  ): Promise<{ modifiedCount: number }> {
    try {
      const existing = await this.webhookRoutingRepository.findById(id)
      if (!existing || existing.isDelete) {
        throw notFoundData('Webhook routing not found')
      }

      const update: any = {
        ...data,
        updatedBy: toObjectId(userProfile.userId),
      }

      const result = await this.webhookRoutingRepository.updateWebhookRouting(
        { _id: toObjectId(id) },
        update
      )

      await this.refreshRedisCache()
      return result
    } catch (error: any) {
      loggerProvider.logger.error('updateWebhookRouting_Error', {
        error: error.message,
        stack: error.stack,
        id,
      })
      throw error
    }
  }

  async deleteWebhookRouting(
    id: string,
    userProfile: UserProfile
  ): Promise<{ modifiedCount: number }> {
    try {
      const existing = await this.webhookRoutingRepository.findById(id)
      if (!existing) {
        throw notFoundData('Webhook routing not found')
      }

      const result = await this.webhookRoutingRepository.updateWebhookRouting(
        { _id: toObjectId(id) },
        { isDelete: true, updatedBy: toObjectId(userProfile.userId) }
      )

      await this.refreshRedisCache()
      return result
    } catch (error: any) {
      loggerProvider.logger.error('deleteWebhookRouting_Error', {
        error: error.message,
        stack: error.stack,
        id,
      })
      throw error
    }
  }


  private async refreshRedisCache(): Promise<void> {
    try {
      const routings = await this.webhookRoutingRepository.getWebhookRoutings({
        isActive: true,
        isDelete: false,
      })
      const payload = routings.map((r) => ({
        mobileNumber: r.mobileNumber,
        appSecret: r.appSecret,
        routingUrl: r.routingUrl,
      }))
      await RedisService.Instance.set(
        REDIS_ROUTING_KEY,
        JSON.stringify(payload),
        REDIS_TTL_SECONDS
      )
    } catch (error: any) {
      loggerProvider.logger.warn('refreshRedisCache_Error', {
        error: error.message,
      })
    }
  }

  public static get Instance() {
    try {
      if (isNil(this.instance)) this.instance = new this()
      return this.instance
    } catch (error: any) {
      loggerProvider.logger.error('Instance_Error', { error: error.message, stack: error.stack })
      throw error
    }
  }
}
