import { MongoWhatsappApiResponseRepository, MongoSocialMessageRepository, toObjectId } from '@anantai/common'
import { IGetPaginatedWhatsappApiResponsesParams, ISaveWhatsappApiErrorParams, ISaveWhatsappApiSuccessParams, IWhatsappApiResponse, WhatsAppMessageStatus } from '../typings'
import { LoggerProvider } from '../provider'

const loggerProvider = LoggerProvider.Instance

export class WhatsappApiResponseService {
  private static instance: WhatsappApiResponseService
  private readonly whatsappApiResponseRepository: MongoWhatsappApiResponseRepository
  private readonly socialMessageRepository: MongoSocialMessageRepository

  constructor() {
    this.whatsappApiResponseRepository = new MongoWhatsappApiResponseRepository()
    this.socialMessageRepository = new MongoSocialMessageRepository()
  }

  /**
   * Save a successful WhatsApp API response (with messageId)
   * Also updates the SocialMessage with the WhatsApp message ID (wamid)
   * @param params - The parameters for saving the response
   */
  async saveSuccessResponse(params: ISaveWhatsappApiSuccessParams): Promise<void> {
    const { messageId, orgId, trackingId, eventName, body, response, mobileNumber } = params

    try {
      await this.whatsappApiResponseRepository.saveWhatsappApiResponse({
        messageId: toObjectId(messageId),
        orgId: toObjectId(orgId),
        trackingId,
        eventName,
        status: 'Success',
        body: typeof body === 'string' ? body : JSON.stringify(body),
        response,
        mobileNumber,
      })
      loggerProvider.logger.info(`${trackingId} WhatsApp API response saved`, {
        eventName,
        messageId:messageId.toString(),
        status: 'Success',
      })



      // Extract wamid from response and update SocialMessage in background
      const whatsappMessageId = response?.messages?.[0]?.id
      if (messageId && whatsappMessageId) {
        // Fire-and-forget update of social message with whatsapp message ID
        setImmediate(async () => {
          try {
            await this.socialMessageRepository.updateSocialMessage(
              { _id: toObjectId(messageId), orgId: toObjectId(orgId) },
              {
                whatsappMessageId,
                messageStatus: WhatsAppMessageStatus.SENT,
              } as any,
            )
          } catch (err: any) {
            loggerProvider.logger.error('updateWhatsappMessageIdById_Error', {
              error: err?.message,
              stack: err?.stack,
              messageId,
            })
          }
        })
      }
    } catch (error: any) {
      loggerProvider.logger.error(`${trackingId} Failed to save WhatsApp API response`, {
        error: error?.message,
        stack: error?.stack,
        messageId,
        eventName,
      })
    }
  }

  /**
   * Save an error WhatsApp API response (without messageId - only trackingId)
   * This is used when transaction is rolled back and messageId doesn't exist
   * @param params - The parameters for saving the error response
   */
  async saveErrorResponse(params: ISaveWhatsappApiErrorParams): Promise<void> {
    const { orgId, trackingId,messageId, eventName, body, error, mobileNumber } = params

    try {
      const errorResponse = error?.response?.data?.error || error?.message || null
      await this.whatsappApiResponseRepository.saveWhatsappApiResponse({
        messageId: toObjectId(messageId),
        orgId: toObjectId(orgId),
        trackingId,
        eventName,
        status: 'Error',
        body: typeof body === 'string' ? body : JSON.stringify(body),
        response: errorResponse,
        mobileNumber,
      })

      // Fire-and-forget update of social message status to FAILED
      setImmediate(async () => {
        try {
          await this.socialMessageRepository.updateSocialMessage(
            { _id: toObjectId(messageId), orgId: toObjectId(orgId) },
            {
              messageStatus: WhatsAppMessageStatus.FAILED,
            } as any,
          )
        } catch (err: any) {
          loggerProvider.logger.error('updateWhatsappMessageIdById_Error', {
            error: err?.message,
            stack: err?.stack,
            messageId,
          })
        }
      })

      loggerProvider.logger.info(`${trackingId} WhatsApp API error response saved`, {
        eventName,
        status: 'Error',
      })
    } catch (err: any) {
      loggerProvider.logger.error(`${trackingId} Failed to save WhatsApp API error response`, {
        error: err?.message,
        stack: err?.stack,
        eventName,
      })
    }
  }

  /**
   * Get WhatsApp API response by message ID
   * @param messageId - The SocialMessage primary key
   * @param orgId - The organization ID
   */
  async getByMessageId(messageId: string, orgId: string): Promise<IWhatsappApiResponse | null> {
    return this.whatsappApiResponseRepository.getWhatsappApiResponse({ messageId, orgId: toObjectId(orgId) }) as any
  }

  /**
   * Get WhatsApp API response by tracking ID
   * @param trackingId - The tracking ID
   * @param orgId - The organization ID
   */
  async getByTrackingId(trackingId: string, orgId: string): Promise<IWhatsappApiResponse | null> {
    return this.whatsappApiResponseRepository.getWhatsappApiResponse({ trackingId, orgId: toObjectId(orgId) }) as any
  }

  /**
   * Get all WhatsApp API responses for a message
   * @param messageId - The SocialMessage primary key
   * @param orgId - The organization ID
   */
  async getAllByMessageId(messageId: string, orgId: string): Promise<IWhatsappApiResponse[]> {
    return this.whatsappApiResponseRepository.getWhatsappApiResponses({ messageId, orgId: toObjectId(orgId) }) as any
  }

  /**
   * Get all WhatsApp API responses by tracking ID
   * @param trackingId - The tracking ID
   * @param orgId - The organization ID
   */
  async getAllByTrackingId(trackingId: string, orgId: string): Promise<IWhatsappApiResponse[]> {
    return this.whatsappApiResponseRepository.getWhatsappApiResponses({ trackingId, orgId: toObjectId(orgId) }) as any
  }

  /**
   * Get paginated WhatsApp API responses with search filters
   * @param params - Pagination and search parameters
   */
  async getPaginated(
    params: IGetPaginatedWhatsappApiResponsesParams,
  ): Promise<{ data: IWhatsappApiResponse[]; total: number; page: number; limit: number; totalPages: number }> {
    const { page, limit, mobileNumber, eventName, status, orgId } = params
    const query: any = {}
    if (mobileNumber) query.mobileNumber = mobileNumber
    if (eventName) query.eventName = eventName
    if (status) query.status = status
    if (orgId) query.orgId = toObjectId(orgId)

    const skip = (page - 1) * limit
    const [data, total] = await Promise.all([
      this.whatsappApiResponseRepository.getWhatsappApiResponses(query, { skip, limit, sort: { createdAt: -1 } }),
      this.whatsappApiResponseRepository.countDocuments(query),
    ])

    return {
      data: data as any,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    }
  }

  /**
   * Hard delete WhatsApp API response by ID
   * @param id - The WhatsappApiResponse primary key
   */
  async deleteById(id: string): Promise<number> {
    try {
      const result = await this.whatsappApiResponseRepository.removeWhatsappApiResponse({ _id: toObjectId(id) })
      const deletedCount = result.deletedCount
      loggerProvider.logger.info(`WhatsApp API response deleted by ID`, { id, deletedCount })
      return deletedCount
    } catch (error: any) {
      loggerProvider.logger.error(`Failed to delete WhatsApp API response by ID`, {
        error: error?.message,
        stack: error?.stack,
        id,
      })
      throw error
    }
  }

  /**
   * Hard delete WhatsApp API responses by mobile number
   * @param mobileNumber - The mobile number
   * @param orgId - The organization ID
   */
  async deleteByMobileNumber(mobileNumber: string, orgId: string): Promise<number> {
    try {
      const result = await this.whatsappApiResponseRepository.removeWhatsappApiResponse({
        mobileNumber,
        orgId: toObjectId(orgId),
      })
      const deletedCount = result.deletedCount
      loggerProvider.logger.info(`WhatsApp API responses deleted by mobile number`, {
        mobileNumber,
        orgId,
        deletedCount,
      })
      return deletedCount
    } catch (error: any) {
      loggerProvider.logger.error(`Failed to delete WhatsApp API responses by mobile number`, {
        error: error?.message,
        stack: error?.stack,
        mobileNumber,
        orgId,
      })
      throw error
    }
  }

  /**
   * Delete WhatsApp API responses by date range
   * @param daysOld - Delete responses older than this many days
   * @param orgId - Optional organization ID filter
   */
  async deleteByDateRange(daysOld: number, orgId?: string): Promise<number> {
    try {
      const dateThreshold = new Date()
      dateThreshold.setDate(dateThreshold.getDate() - daysOld)

      const query: any = {
        createdAt: { $lt: dateThreshold },
      }

      if (orgId) {
        query.orgId = toObjectId(orgId)
      }

      const result = await this.whatsappApiResponseRepository.removeWhatsappApiResponse(query)
      const deletedCount = result.deletedCount
      loggerProvider.logger.info(`WhatsApp API responses deleted by date range`, {
        daysOld,
        orgId,
        dateThreshold,
        deletedCount,
      })
      return deletedCount
    } catch (error: any) {
      loggerProvider.logger.error(`Failed to delete WhatsApp API responses by date range`, {
        error: error?.message,
        stack: error?.stack,
        daysOld,
        orgId,
      })
      throw error
    }
  }

  /**
   * Delete WhatsApp API responses by hours range
   * @param hoursOld - Delete responses older than this many hours
   * @param orgId - Optional organization ID filter
   */
  async deleteByHoursRange(hoursOld: number, orgId?: string): Promise<number> {
    try {
      const dateThreshold = new Date()
      dateThreshold.setHours(dateThreshold.getHours() - hoursOld)

      const query: any = {
        createdAt: { $lt: dateThreshold },
      }

      if (orgId) {
        query.orgId = toObjectId(orgId)
      }

      const result = await this.whatsappApiResponseRepository.removeWhatsappApiResponse(query)
      const deletedCount = result.deletedCount
      loggerProvider.logger.info(`WhatsApp API responses deleted by hours range`, {
        hoursOld,
        orgId,
        dateThreshold,
        deletedCount,
      })
      return deletedCount
    } catch (error: any) {
      loggerProvider.logger.error(`Failed to delete WhatsApp API responses by hours range`, {
        error: error?.message,
        stack: error?.stack,
        hoursOld,
        orgId,
      })
      throw error
    }
  }

  public static get Instance(): WhatsappApiResponseService {
    if (!this.instance) {
      this.instance = new this()
    }
    return this.instance
  }
}
