import {
  ISocialContract,
  ISocialMessage,
  LeadSource,
  MessageDirection,
  ReplyInterface,
  SendToAgent,
  SocialMediaType,
  SocialMessageRequest,
  WebhookEventType,
  IMetaAttributes,
  IOrganizationConfiguration,
  IWelcomeMessage,
  Language,
  MediaTypeEnum,
  PaginateDataType,
  WhatsAppMessageStatus,
  IWhatsAppReferral,
  WhatsAppTemplateType,
  AppointmentTemplateType,
  IWhatsAppTemplate,
} from '../typings'
import {
  isNil,
  parseWhatsAppWebhook,
  parseInstagramWebhook,
  unauthorized,
  getMobileWithCountryCode,
  formatAIMessage,
  getPaginateData,
  paginate,
  badRequest,
  extractButtonLabels,
  resolveTemplateComponents,
  buildTemplateVariables,
} from '../utils'
import { TimezoneUtil } from '../utils/timezone.util'
import { validateBody } from '../utils/validateBody'
import { CallAlertBodyDto, AppointmentReminderDto, MissedAppointmentDto, PostAppointmentFeedbackDto } from '../dto/templateBodies'
import {
  MongoLeadSocialRepository,
  MongoS3TempKeyRepository,
  MongoSocialContactRepository,
  MongoSocialMessageRepository,
  MongoAIErrorRepository,
  MongoAppointmentRepository,
  MongoMetaWebhookPayloadRepository,
  MongoDoctorRepository,
  toObjectId,
} from '@anantai/common'
import { UserProfile } from '../typings'
import { LoggerProvider } from '../provider/logger.provider'
import { WhatsAppChatService } from './meta/whatsAppChat'
import { Transactional } from '@anantai/common'
import { AxiosService } from './axios.service'
import { isEmpty, pick } from 'lodash'
import { redisConfig, awsConfigurationKey } from '../config'
import { S3Service } from './aws'
import { LeadService } from './lead.service'
import { MetaService } from './meta/metaServices'
import { QueueService } from './queue.service'
import { OrganizationConfigurationService } from './organizationConfiguration.service'
import { MessageQuery, WhatsappMediaDto, SendTemplateByReferenceDto } from '../dto'
import { RedisService } from './redis.service'
import { replaceTemplateVariables } from '../utils/templateUtils'
import { Messages } from '../constants'
import moment from 'moment-timezone'
import { validateMessageContent } from '../dto/validators/IsSafeMessage.validator'

const loggerProvider = LoggerProvider.Instance
export class SocialService {
  private static instance: SocialService
  private readonly axiosService = AxiosService.Instance
  private readonly s3Service: S3Service
  private readonly s3TempKeyRepository: MongoS3TempKeyRepository
  private readonly socialContactRepository: MongoSocialContactRepository
  private readonly socialMessageRepository: MongoSocialMessageRepository
  private readonly leadSocialRepository: MongoLeadSocialRepository
  private readonly organizationConfigurationService: OrganizationConfigurationService
  private readonly queueService: QueueService
  private readonly useQueue = redisConfig.useQueue
  private readonly redisService: RedisService
  private readonly aiErrorRepository: MongoAIErrorRepository
  private readonly appointmentRepository: MongoAppointmentRepository
  private readonly doctorsRepository: MongoDoctorRepository
  private readonly metaWebhookPayloadRepository: MongoMetaWebhookPayloadRepository
  private readonly CACHE_TTL = 3600 * 24 // 23 hour in seconds
  private readonly CACHE_KEY_PREFIX = 'whatsApp:'
  constructor() {
    this.axiosService = AxiosService.Instance
    this.s3Service = new S3Service()
    this.redisService = RedisService.Instance
    this.socialContactRepository = new MongoSocialContactRepository()
    this.socialMessageRepository = new MongoSocialMessageRepository()
    this.leadSocialRepository = new MongoLeadSocialRepository()
    this.s3TempKeyRepository = new MongoS3TempKeyRepository()
    this.organizationConfigurationService = new OrganizationConfigurationService()
    this.queueService = QueueService.Instance
    this.aiErrorRepository = new MongoAIErrorRepository()
    this.appointmentRepository = new MongoAppointmentRepository()
    this.doctorsRepository = new MongoDoctorRepository()
    this.metaWebhookPayloadRepository = new MongoMetaWebhookPayloadRepository()
    // Enable queue if Redis is configured
  }

  /**
   * Process webhooks dynamically based on the webhook type
   * @param webhookBody - The webhook request body
   * @param orgId - Organization ID
   */
  async processWebhook(
    webhookBody: any,
    orgId: string,
    config: IOrganizationConfiguration,
    trackingId: string,
  ): Promise<void> {
    try {
      const webhookType = this.identifyWebhookType(webhookBody)
      loggerProvider.logger.info(`[${trackingId}] Processing webhook for orgId: ${orgId}`, { webhookType, trackingId })
      // Fetch organization configuration from database
      // Determine webhook type from the payload

      // Route to appropriate handler based on webhook type
      switch (webhookType) {
        case WebhookEventType.WHATSAPP_MESSAGE:
          await this.processWhatsAppMessageWebhook(webhookBody, orgId, config, trackingId)
          break
        case WebhookEventType.INSTAGRAM_MESSAGE:
          await this.processInstagramMessageWebhook(webhookBody, orgId, config, trackingId)
          break
        case WebhookEventType.FACEBOOK_LEADGEN:
          await this.processFacebookLeadGenWebhook(webhookBody, config)
          break
        default:
          loggerProvider.logger.error('Unknown webhook type:', { webhookBody })
          break
      }
    } catch (error: any) {
      loggerProvider.logger.error(`[${trackingId}] processWebhook_Error`, {
        error: error.message,
        stack: error.stack,
        orgId,
        trackingId,
      })
      // Don't throw - we don't want to fail the webhook
    }
  }

  /**
   * Identify webhook type based on the payload structure
   * @param webhookBody - The webhook request body
   * @returns WebhookEventType
   */
  private identifyWebhookType(webhookBody: any): WebhookEventType | null {
    // Check if this is a WhatsApp Business Account webhook
    if (
      webhookBody.object === 'whatsapp_business_account' ||
      webhookBody.entry?.[0]?.changes?.[0]?.field === 'messages'
    ) {
      return WebhookEventType.WHATSAPP_MESSAGE
    }

    // Check if this is an Instagram message webhook
    if (webhookBody.object === 'instagram' && webhookBody.entry?.[0]?.messaging) {
      return WebhookEventType.INSTAGRAM_MESSAGE
    }

    // Check if this is a Facebook Lead Generation webhook
    if (webhookBody.object === 'page' && webhookBody.entry?.[0]?.changes?.[0]?.field === 'leadgen') {
      return WebhookEventType.FACEBOOK_LEADGEN
    }

    return null
  }

  /**
   * Process WhatsApp message webhook
   * @param webhookBody - The webhook request body
   * @param orgId - Organization ID
   * @param metaConfig - Meta configuration from database
   */
  private async processWhatsAppMessageWebhook(
    webhookBody: any,
    orgId: string,
    config: IOrganizationConfiguration,
    trackingId: string,
  ): Promise<void> {
    // Check if this is a status update webhook
    const statuses = webhookBody?.entry?.[0]?.changes?.[0]?.value?.statuses
    if (statuses && statuses.length > 0) {
      this.processWhatsAppStatusWebhook(statuses, trackingId, orgId)
      return
    }

    const result = parseWhatsAppWebhook(webhookBody)
    await this.processSocialMediaWebhook(
      result,
      orgId,
      SocialMediaType.WHATSAPP,
      'processWhatsAppMessageWebhook',
      config,
      trackingId,
    )
  }

  /**
   * Process WhatsApp status webhook (sent, delivered, read, failed)
   * Updates message status in background - does not block webhook response
   * @param statuses - Array of status updates from webhook
   * @param trackingId - Tracking ID for logging
   */
  private async processWhatsAppStatusWebhook(statuses: any[], trackingId: string, orgId: string): Promise<void> {
    // Find the MetaWebhookPayload for this status webhook (saved by strategy)
    const webhookPayload = await this.metaWebhookPayloadRepository.getMetaWebhookPayload(
      { orgId: toObjectId(orgId) as any, messageType: 'statuses', processedStatus: 'received' },
      { sort: { createdAt: -1 } } as any,
    )

    let finalProcessedStatus: string = 'processed'
    let finalErrorMessage: string | undefined

    for (const status of statuses) {
      const whatsappMessageId = status.id
      const statusValue = status.status as string

      // Map WhatsApp status to our enum
      let messageStatus: WhatsAppMessageStatus
      switch (statusValue) {
        case 'sent':
          messageStatus = WhatsAppMessageStatus.SENT
          break
        case 'delivered':
          messageStatus = WhatsAppMessageStatus.DELIVERED
          break
        case 'read':
          messageStatus = WhatsAppMessageStatus.READ
          break
        case 'failed':
          messageStatus = WhatsAppMessageStatus.FAILED
          break
        default:
          loggerProvider.logger.info(`[${trackingId}] Unknown WhatsApp status: ${statusValue}`, {
            whatsappMessageId,
            statusValue,
          })
          continue
      }

      // Extract error message when status is failed
      let errorMessage: string | undefined
      if (statusValue === 'failed' && status.errors && status.errors.length > 0) {
        const error = status.errors[0]
        errorMessage = `[${error.code}] ${error.title} - ${error.error_data?.details || error.message}`
        // If any status failed, mark the whole payload as failed
        finalProcessedStatus = 'failed'
        finalErrorMessage = errorMessage
      }

      loggerProvider.logger.info(`[${trackingId}] Processing WhatsApp status update`, {
        whatsappMessageId,
        status: messageStatus,
      })

      // Update social message in background - does not block
      this.socialMessageRepository.updateSocialMessage(
        { whatsappMessageId, orgId: toObjectId(orgId) } as any,
        { messageStatus, ...(errorMessage ? { errorMessage } : {}) } as any,
      )
    }

    // Update MetaWebhookPayload by _id for superadmin monitoring (once per webhook, not per status)
    if (webhookPayload?._id) {
      this.metaWebhookPayloadRepository.updateMetaWebhookPayload(
        { _id: webhookPayload._id } as any,
        {
          processedStatus: finalProcessedStatus,
          ...(finalErrorMessage ? { errorMessage: finalErrorMessage } : {}),
        } as any,
      )
    }
  }

  /**
   * Add message to queue for processing
   * This ensures messages are processed sequentially per user
   */
  private async addMessageToQueue(replyData: ReplyInterface): Promise<void> {
    try {
      await this.queueService.addWebhookJob(replyData)
    } catch (error: any) {
      loggerProvider.logger.error(
        'Failed to add message to queue, falling back to direct processing',
        'addMessageToQueue',
        { replyData, error },
      )
      // Fallback to direct processing if queue fails
      await this.sendFinalResponse(replyData)
    }
  }

  /**
   * Process Instagram message webhook
   * @param webhookBody - The webhook request body
   * @param orgId - Organization ID
   * @param metaConfig - Meta configuration from database
   */
  private async processInstagramMessageWebhook(
    webhookBody: any,
    orgId: string,
    config: IOrganizationConfiguration,
    trackingId: string,
  ): Promise<void> {
    const result = parseInstagramWebhook(webhookBody)
    await this.processSocialMediaWebhook(
      result,
      orgId,
      SocialMediaType.INSTAGRAM,
      'processInstagramMessageWebhook',
      config,
      trackingId,
    )
  }

  /**
   * Generic method to process social media webhooks (WhatsApp, Instagram, Facebook)
   * @param result - Parsed webhook data
   * @param orgId - Organization ID
   * @param source - Source platform (WHATSAPP, INSTAGRAM, etc.)
   * @param methodName - Method name for logging
   * @param metaConfig - Meta configuration from database
   */

  private async processSocialMediaWebhook(
    result: any,
    orgId: string,
    source: SocialMediaType,
    methodName: string,
    config: IOrganizationConfiguration,
    trackingId: string,
  ): Promise<void> {
    const metaConfig = config.metaAttributes
    const replyData: ReplyInterface = {
      message: '',
      messageId: null,
      socialId: '',
      orgId,
      isBlocked: false,
      mediaId: '',
      mobileNumber: '',
      welcomeMessage: null,
      timestamp: TimezoneUtil.nowUTC(),
      messageType: MediaTypeEnum.text,
      updateDate: TimezoneUtil.nowUTC(),
      mediaUploadKey: '',
      trackingId,
      source,
      metaConfig,
      phoneNumberId: config.phoneNumbersId[0],
      isFirstMessage: false,
    }
    try {
      const contractId = Object.keys(result)
      if (contractId.length <= 0) {
        return
      }

      //   loggerProvider.logger.info(`process Social MediaWebhook orgId: ${orgId}`, { result })
      const messages = []
      for (const key in result) {
        // Extract Social Media ID and Message ID for timing
        replyData.socialId = key
        const { contactId,phoneNumberId, updatedAt, mobileNumber, welcomeMessage, isNewMessage, isBlocked } =
          await this.saveMessageAndCreateLead(
            {
              ...result[key]['contact'],
              createdAt: TimezoneUtil.nowUTC(),
              orgId,
              updatedAt: TimezoneUtil.nowUTC(),
            },
            config,
            trackingId,
            result[key].referral,
          )

        if(phoneNumberId){
          replyData.phoneNumberId  = phoneNumberId
        }  
       
        replyData.isFirstMessage = isNewMessage
        replyData.isBlocked = isBlocked
        replyData.welcomeMessage = welcomeMessage
        replyData.mobileNumber = mobileNumber ?? ''
        replyData.updateDate = updatedAt
        const data = result[key]['message'].map((value: ISocialMessage) => {
          if (['audio', 'image', 'document'].includes(value.type)) {
            const bucketKey = `${orgId}/${key}/${MessageDirection.INBOUND}/${value.fileId}`
            return {
              ...value,
              orgId,
              contactId,
              bucketKey,
              trackingId: replyData.trackingId,
              createdAt: TimezoneUtil.nowUTC(),
              updatedAt: TimezoneUtil.nowUTC(),
            }
          } else {
            return {
              ...value,
              orgId,
              contactId,
              trackingId: replyData.trackingId,
              createdAt: TimezoneUtil.nowUTC(),
              updatedAt: TimezoneUtil.nowUTC(),
            }
          }
        }) as ISocialMessage[]
        replyData.message = data[0].body ?? ''
        replyData.mediaId = data[0].fileId ?? ''
        replyData.messageType = data[0].type ?? ''
        replyData.messageId = data[0].whatsappMessageId ?? ''
        replyData.socialId = key
        replyData.mediaUploadKey = data[0].bucketKey ?? ''
        messages.push(...data)
      }
      loggerProvider.logger.info(`[${replyData.trackingId}] Saving social messages to DB`, {
        orgId,
        trackingId: replyData.trackingId,
        messageCount: messages.length,
      })

      // Validate message content for script injection before saving
      const messageBody = replyData.message || ''
      const validationResult = validateMessageContent(messageBody)
      if (!validationResult.isValid) {
        loggerProvider.logger.warn(`[${replyData.trackingId}] Invalid message content detected — skipping processing`, {
          orgId,
          trackingId: replyData.trackingId,
          socialId: replyData.socialId,
          reason: validationResult.description,
        })
        // Save messages with INVALID status so they appear in DB for review
        for (const msg of messages) {
          await this.socialMessageRepository.saveSocialMessage({
            ...msg,
            messageStatus: WhatsAppMessageStatus.INVALID,
          } as any)
        }
        return
      }

      for (const msg of messages) {
        await this.socialMessageRepository.saveSocialMessage(msg as any)
      }

      await this.setCaseDataForUser(replyData.socialId, new Date().toISOString())

      // Increment unread message count and update lastActivityAt for the lead (background, non-blocking)
      LeadService.Instance.incrementUnReadMessageCount(replyData.socialId, orgId)

      if (replyData.isBlocked) {
        return
      }
      if (replyData.messageId && !replyData.isFirstMessage) {
        await WhatsAppChatService.Instance.sendTypingIndicator({
          whatsappMessageId: replyData.messageId,
          metaConfig,
          trackingId,
          phoneNumberId: replyData.phoneNumberId,
        })
      }

      // STEP 2: Add to queue for processing (if queue is enabled)
      if (this.useQueue) {
        loggerProvider.logger.info(`[${replyData.trackingId}] Adding message to queue for processing`, {
          orgId,
          trackingId: replyData.trackingId,
          socialId: replyData.socialId,
        })
        await this.addMessageToQueue(replyData)
        // Note: Don't end webhook here - the queue processor will handle the rest and end the webhook
      } else {
        loggerProvider.logger.info(`[${replyData.trackingId}] Processing message directly (queue disabled)`, {
          orgId,
          trackingId: replyData.trackingId,
          socialId: replyData.socialId,
        })
        await this.sendFinalResponse(replyData)
      }
    } catch (error: any) {
      loggerProvider.logger.errorWithJson(`[${replyData.trackingId}] Error during ${methodName}`, methodName, {
        socialId: replyData.socialId,
        trackingId: replyData.trackingId,
        source,
        error,
      })
    }
  }

  async sendFinalResponse({
    message,
    socialId,
    orgId,
    mediaId,
    messageType,
    mediaUploadKey,
    trackingId,
    messageId,
    mobileNumber,
    source,
    metaConfig,
    phoneNumberId,
    welcomeMessage,
    isFirstMessage,
  }: ReplyInterface) {
    // This method is called from queue processor or directly (if queue disabled)

    try {
      loggerProvider.logger.info(`[${trackingId}] sendFinalResponse started`, {
        orgId,
        trackingId,
        socialId,
        messageType,
      })
      const agentsData: SendToAgent = {
        orgId,
        socialId,
        userId: socialId,
        messageType,
        mobileNumber,
        isMediaMessage: messageType !== 'text',
        isTextMessage: messageType === 'text',
        mediaUrl: '',
        message,
        metadata: '',
        timestamp: TimezoneUtil.nowUTC(),
        source,
        input: message,
        user_id: socialId,
        welcomeMessage,
        trackingId: trackingId,
        messageId,

        // Pass trackingId for AI timing tracking
      }

      // Use metaConfig from database or fallback to env
      const config = metaConfig

      // Validate media type
      if (messageType !== 'text' && config.supportMediaType.indexOf(messageType) < 0) {
        loggerProvider.logger.error(`[${trackingId}] Unsupported media type`, {
          socialId,
          source,
          messageType,
          trackingId,
        })
        await this.sendSocialMessage(
          {
            message: 'We are not supporting this type of media',
            socialId,
            orgId,
            messageId,
            source,
            trackingId,
            template: null,
            isTemplated: false,
            needToAskForLead: false,
          },
          config,
          [phoneNumberId]
        )
        return
      }

      // Download media if needed
      if (!isEmpty(mediaId) && config.supportMediaType.indexOf(messageType) >= 0) {
        loggerProvider.logger.info(`[${trackingId}] Downloading and uploading media to S3`, {
          trackingId,
          mediaId,
          messageType,
        })
        await this.downloadMediaAndUploadS3AndGetKey(mediaId, mediaUploadKey, source, config, trackingId)
        agentsData.mediaUrl = (await this.getImageDownloadSignInUrl(mediaUploadKey)) ?? ''
        if (messageType === 'audio') {
          const id = new Date().valueOf().toString()
          const replyBackKey = `${orgId}/${socialId}/${MessageDirection.OUTBOUND}/${id}.mp3`
          const { keyId } = await this.s3Service.getS3Key(replyBackKey, 'audio/mp3', orgId, {
            socialId,
            mediaType: MediaTypeEnum.audio,
            fileName: `${id}.mp3`,
          })
          agentsData['uploadMediaKey'] = replyBackKey
          agentsData['responseId'] = keyId
          agentsData['publicBucketName'] = awsConfigurationKey.s3Config.publicBucketName
          agentsData['publicBucketAccessId'] = awsConfigurationKey.s3Config.publicBucketAccessId
          agentsData['publicBucketSecretAccessKey'] = awsConfigurationKey.s3Config.publicBucketSecretAccessKey
          agentsData['bucketRegion'] = awsConfigurationKey.s3Config.publicBucketName
        }
      }

      if (isFirstMessage) {
        loggerProvider.logger.info(`[${trackingId}] first message received, continuing to AI agent`, { trackingId })
        return
      }

      // Send to AI and reply to user
      if (!isEmpty(agentsData.message) || !isEmpty(agentsData.mediaUrl)) {
        loggerProvider.logger.info(`[${trackingId}] Sending message to AI agent`, {
          trackingId,
          socialId,
          orgId,
          hasMedia: !isEmpty(agentsData.mediaUrl),
        })
        await this.replyToUser(agentsData, config, phoneNumberId)

        loggerProvider.logger.info(`[${trackingId}] Successfully completed processing`, {
          socialId,
          source,
          orgId,
          trackingId,
          messageType,
        })
      } else {
        loggerProvider.logger.error(`[${trackingId}] Message coming empty from user`, {
          socialId,
          source,
          orgId,
          trackingId,
          agentsData,
        })
      }
    } catch (error: any) {
      loggerProvider.logger.error(`[${trackingId}] sendFinalResponse_Error`, {
        error: error.message,
        stack: error.stack,
        socialId,
        source,
        orgId,
        trackingId,
      })
    }
  }

  async replyToUser(body: SendToAgent, metaConfig: IMetaAttributes,phoneNumberId:string) {
    const trackingId = body.trackingId
    try {
      loggerProvider.logger.info(`[${trackingId}] replyToUser started`, {
        trackingId,
        socialId: body.socialId,
        orgId: body.orgId,
      })
      let needToAskForLead = true
      let message = null
      let needToReplyUser = true
      let buttons = [] as string[]
      if (body.mobileNumber && body.mobileNumber.length >= 2) {
        needToAskForLead = false
        loggerProvider.logger.info(`[${trackingId}] Calling AI service`, { trackingId, socialId: body.socialId })
        const { message: aiMessage, buttons: b, needToReplyUser: need } = await this.sendMessageToAI(body, metaConfig)
        message = aiMessage
        buttons = b
        needToReplyUser = need
        loggerProvider.logger.info(`[${trackingId}] AI response received`, {
          trackingId,
          socialId: body.socialId,
          needToReplyUser,
        })
      }

      if (needToReplyUser && message) {
        await this.sendSocialMessage(
          {
            message,
            buttons,
            socialId: body.socialId,
            orgId: body.orgId,
            source: body.source,
            isTemplated: false,
            needToAskForLead,
            template: null,
            messageId: body.messageId,
            trackingId,
          },
          metaConfig,
        [phoneNumberId]
        )
      }

      try {
        if (body.welcomeMessage) {
          await this.sendSocialMessage(
            {
              message: '',
              socialId: body.socialId,
              orgId: body.orgId,

              mediaObject: {
                bucketKey: null,
                publicUrl: body.welcomeMessage.audioS3Url ?? '',
                type: MediaTypeEnum.audio,
              },
              isTemplated: false,
              template: null,
              needToAskForLead: false,
            },
            metaConfig,
            [phoneNumberId]
          )
        }
      } catch (error) {
        loggerProvider.logger.error(`[${trackingId}] replyToUser Error`, {
          socialId: body.socialId,
          orgId: body.orgId,
          trackingId,
        })
      }

      loggerProvider.logger.info(`[${trackingId}] Message sent to user successfully`, {
        socialId: body.socialId,
        source: body.source,
        orgId: body.orgId,
        trackingId,
        needToAskForLead,
      })
    } catch (error: any) {
      loggerProvider.logger.error(`[${trackingId}] replyToUser_Error`, {
        error: error.message,
        stack: error.stack,
        socialId: body.socialId,
        orgId: body.orgId,
        trackingId,
      })
      throw error
    }
  }

  async sendMessageToAI(
    body: SendToAgent,
    metaConfig: IMetaAttributes,
  ): Promise<{ message: string | null; buttons: string[]; needToReplyUser: boolean }> {
    const url = metaConfig.whatsappAgentsUrl
    const trackingId = body.trackingId

    if (!body.isTextMessage) {
      loggerProvider.logger.info(`[${trackingId}] Non-text message received, processing media`, {
        trackingId,
        socialId: body.socialId,
        messageType: body.messageType,
      })
    }
    try {
      loggerProvider.logger.info(`[${trackingId}] Sending request to AI agents`, {
        trackingId,
        socialId: body.socialId,
        url,
      })
      const AiResponse = await this.axiosService.post(url, body)
      const result = formatAIMessage(AiResponse)
      if (result.message.length > 1) {
        loggerProvider.logger.info(`[${trackingId}] AI response received successfully`, {
          trackingId,
          socialId: body.socialId,
          responseLength: result.message.length,
        })
        return { ...result, needToReplyUser: true }
      }

      loggerProvider.logger.error(`[${trackingId}] Empty response from AI`, { trackingId, result, url, body })

      // Save error to database for empty response
      await this.aiErrorRepository.saveAIError({
        trackingId,
        agentUrl: url,
        requestBody: body,
        responseBody: AiResponse,
        errorMessage: 'Empty response from AI',
        orgId: toObjectId(body.orgId),
        socialId: body.socialId,
        isResolved: false,
        createdAt: TimezoneUtil.nowUTC(),
        updatedAt: TimezoneUtil.nowUTC(),
      })

      if (!body.isTextMessage) {
        return {
          message: null,
          buttons: [],
          needToReplyUser: false,
        }
      }
      return {
        needToReplyUser: true,
        message: `Hello! Our sincere apologies for the technical glitch you encountered just now. \u{1F64F} We know this interrupted your flow.

Could you please try again? \u{2060}`,
        buttons: [],
      }
    } catch (error: any) {
      loggerProvider.logger.error(`[${trackingId}] Failed to get AI response`, 'sendMessageToAI', {
        source: body.source,
        message: body.message,
        url,
        body,
        messageType: body.messageType,
        socialId: body.socialId,
        error: error instanceof Error ? error.message : error,
        stack: error?.stack,
        trackingId,
      })

      // Save error to database for exceptions
      await this.aiErrorRepository.saveAIError({
        trackingId,
        agentUrl: url,
        requestBody: body,
        responseBody: error,
        errorMessage: error instanceof Error ? error.message : String(error),
        orgId: toObjectId(body.orgId),
        socialId: body.socialId,
        isResolved: false,
        createdAt: TimezoneUtil.nowUTC(),
        updatedAt: TimezoneUtil.nowUTC(),
      })
      return {
        message: `Hello! Our sincere apologies for the technical glitch you encountered just now. \u{1F64F} We know this interrupted your flow.

Could you please try again? \u{2060}`,
        buttons: [],
        needToReplyUser: true,
      }
    }
  }

  @Transactional
  async saveMessageAndCreateLead(
    body: Omit<ISocialContract, 'contactId'>,
    config: IOrganizationConfiguration,
    trackingId: string,
    referral?: IWhatsAppReferral,
    options: { session?: any } = {},
  ): Promise<
    ISocialContract & {
      isNewMessage: boolean
      welcomeMessage: IWelcomeMessage | null
    }
  > {
    try {
      const data = await this.createLeadAndSaveMessage(body, config, trackingId, referral ?? null, options)
      if (data.isBlocked) {
        return { ...data, welcomeMessage: null, isNewMessage: false }
      }
      if (data.isNewMessage && data.mobileNumber) {
        if (config.whatsappTemplate && config.whatsappTemplate[WhatsAppTemplateType.WELCOME_MESSAGE] && config.whatsappTemplate[WhatsAppTemplateType.WELCOME_MESSAGE].isEnabled !== false) {
          await this.sendSocialMessageWithTransactions(
            {
              message: config.whatsappTemplate[WhatsAppTemplateType.WELCOME_MESSAGE].messageBody ?? '',
              socialId: data.mobileNumber,
              source: SocialMediaType.WHATSAPP,
              orgId: config.orgId as any,
              isTemplated: true,
              template: config.whatsappTemplate[WhatsAppTemplateType.WELCOME_MESSAGE],
              buttons: config.whatsappTemplate[WhatsAppTemplateType.WELCOME_MESSAGE].buttons ?? [],
              templateVariables: {
                leadName: data.name ?? '',
              },
              needToAskForLead: false,
              trackingId,
            },
            config.metaAttributes,
            config.phoneNumbersId,
            options,
          )
        }
        return { ...data, welcomeMessage: null, isNewMessage: true }
      }
      if (data.isFirstLanguage && data.mobileNumber && data.language) {
        await LeadService.Instance.updateLanguageOfLead(data.mobileNumber, data.language.toLocaleUpperCase(), config)
        const welcomeMessage = config.welcomeMessage ?? {}
        if (welcomeMessage[data.language.toLocaleUpperCase()]) {
          return { ...data, welcomeMessage: welcomeMessage[data.language.toLocaleUpperCase()] }
        }
      }
      return { ...data, welcomeMessage: null }
    } catch (error: any) {
      loggerProvider.logger.error(`${trackingId}_saveMessageAndCreateLead_Error`, {
        error: error.message,
        stack: error.stack,
        socialId: body.socialId,
        orgId: body.orgId,
      })
      throw error
    }
  }

  async createLeadAndSaveMessage(
    body: Omit<ISocialContract, 'contactId'>,
    config: IOrganizationConfiguration,
    trackingId: string,
    referral?: IWhatsAppReferral | null,
    options: { session?: any } = {},
  ): Promise<
    ISocialContract & {
      isNewMessage: boolean
      isFirstLanguage: boolean
      isLanguageSelectedByUser: boolean
    }
  > {
    try {
      const data = await this.saveAndGetSocialContact(body, trackingId,config.phoneNumbersId[0], options)
      if (data.isBlocked) {
        return { ...data, isNewMessage: false, isFirstLanguage: false, isLanguageSelectedByUser: false }
      }
      if (data.isNewMessage && data.mobileNumber) {
        await LeadService.Instance.validateAndSaveTheLead(
          {
            name: data.name,
            mobileNumber: data.mobileNumber,
            source: LeadSource.WHATSAPP,
            isValidName: false,
            language: Language.HINDI,
            notes: `Lead from Whatsapp Form id`,
            ...(referral && { referral }),
          },
          config,
          options,
        )
      }
      return data
    } catch (error: any) {
      loggerProvider.logger.error(`${trackingId}_CreateLeadAndSaveMessage_Error`, {
        error: error.message,
        stack: error.stack,
        socialId: body.socialId,
        orgId: body.orgId,
      })
      throw error
    }
  }

  async saveAndGetSocialContact(
    body: Omit<ISocialContract, 'contactId' | 'isBlocked'>,
    trackingId: string,
    phoneNumberId:string,
    options = {},
  ): Promise<
    ISocialContract & {
      isNewMessage: boolean
      isFirstLanguage: boolean
      isLanguageSelectedByUser: boolean
    }
  > {
    try {
      const contractIdData = await this.socialContactRepository.getSocialContact(
        {
          socialId: body.socialId,
          orgId: toObjectId(body.orgId),
        },
        options,
      )

      if (contractIdData) {
        if (contractIdData.isBlocked) {
          return {
            ...contractIdData,
            isNewMessage: false,
            isFirstLanguage: false,
            isLanguageSelectedByUser: false,
          } as any
        }
        if (
          !(contractIdData.mobileNumber && contractIdData.mobileNumber.length <= 2) &&
          contractIdData.socialType !== (SocialMediaType.WHATSAPP as string)
        ) {
          body.mobileNumber =
            (await this.getMobileNumber(contractIdData.socialId, contractIdData.socialType as SocialMediaType, body.orgId)) ?? ''
          contractIdData.mobileNumber = body.mobileNumber
        }

        contractIdData['phoneNumberId'] = body.phoneNumberId ?? contractIdData.phoneNumberId ?? phoneNumberId
        // Only persist language when the user actually selected one via WhatsApp button.
        // If contact already has a language, do not overwrite it on subsequent messages.
        const shouldWriteLanguage = !isNil(body.language) && isNil(contractIdData.language)
        await this.socialContactRepository.updateSocialContact(
          {
            _id: contractIdData.contactId,
          } as any,
          {
            ...pick(body, ['lastSeen', 'id']),
            ...(shouldWriteLanguage ? { language: body.language } : {}),
            ...(body.name && body.name.length > 2 ? { name: body.name } : {}),
            updatedAt: TimezoneUtil.nowUTC(),
            phoneNumberId:body.phoneNumberId ?? contractIdData.phoneNumberId ?? phoneNumberId,
          } as any,
          options,
        )
        const isLanguageSelectedByUser = !isNil(body.language) || !isNil(contractIdData.language)
        const isFirstLanguage = shouldWriteLanguage
        return {
          ...contractIdData,
          isNewMessage: false,
          isFirstLanguage,
          isLanguageSelectedByUser,
          language: shouldWriteLanguage ? body.language : contractIdData.language,
        } as any
      } else {
        let isFirstLanguage = !isNil(body.language)

        const result = await this.socialContactRepository.saveSocialContact(
          {
             ...body,
             phoneNumberId:body.phoneNumberId ?? phoneNumberId,
            isBlocked: false,
            updatedAt: TimezoneUtil.nowUTC(),
            createdAt: TimezoneUtil.nowUTC(),
          } as any,
          options,
        )

        return {
          isLanguageSelectedByUser: !isNil(body.language),
          ...result,
          isNewMessage: true,
          isFirstLanguage,
        } as any
      }
    } catch (error: any) {
      loggerProvider.logger.error(`${trackingId}_saveAndGetSocialContact_Error`, {
        error: error.message,
        stack: error.stack,
        socialId: body.socialId,
        orgId: body.orgId,
      })
      throw error
    }
  }

  async getMobileNumber(socialId: string, source: SocialMediaType, orgId?: string): Promise<string | null> {
    try {
      if (source === SocialMediaType.WHATSAPP) {
        return socialId
      }
      const query = {
        ...(source === SocialMediaType.INSTAGRAM ? { instagramId: socialId } : {}),
        ...(source === SocialMediaType.MESSENGER ? { messengerId: socialId } : {}),
        ...(orgId ? { orgId: toObjectId(orgId) } : {}),
      }

      const result = await this.leadSocialRepository.getLeadSocial(query)
      return result ? ((result as any).whatsappId ?? null) : null
    } catch (error: any) {
      loggerProvider.logger.error('getMobileNumber_Error', {
        error: error.message,
        stack: error.stack,
        socialId,
        source,
      })
      throw error
    }
  }

  public async sendSocialMessage(body: SocialMessageRequest, metaConfig: IMetaAttributes,phoneNumberIds:string[]) {
    const trackingId = body.trackingId ?? `replyBack_${body.orgId}_${Date.now()}`
    try { 
      if(phoneNumberIds.length === 0){
        loggerProvider.logger.error(`[${trackingId}] No phone numbers available to send message`, {
          orgId: body.orgId,
          socialId: body.socialId,
          trackingId,
        })
        return 
      }  
      const { contactId, socialType, phoneNumberId } = await this.saveAndGetSocialContact(
        {
          socialId: body.socialId,
          name: body.name ?? '',
          mobileNumber: SocialMediaType.WHATSAPP === body.source ? body.socialId : '',
          socialType: body.source ?? SocialMediaType.WHATSAPP,
          lastSeen: TimezoneUtil.nowUTC(),
          createdAt: TimezoneUtil.nowUTC(),
          orgId: body.orgId,
          updatedAt: TimezoneUtil.nowUTC()
        },
        trackingId,
        phoneNumberIds[0],
      )
      // Every templated send now goes through the unified dynamic flow.
      // For templates without stored `components`, build them on the fly from
      // legacy fields (bodyObject, buttons, headerImageUrl, imageUrl, documents).
      const resolvedComponents = body.isTemplated && body.template
        ? resolveTemplateComponents(body.template, body.bodyObject, body.buttons, body.headerImageUrl)
        : []
      // SocialMessage.buttons stays string[]: resolve labels from the components
      // we will actually send so the DB shape is stable.
      const persistedButtons = resolvedComponents.length > 0
        ? extractButtonLabels(resolvedComponents, body.templateVariables ?? {})
        : (body.buttons ?? [])
      const saveResult = {
        ...pick(body, ['orgId', 'userType', 'createdBy']),
        contactId,
        createdAt: TimezoneUtil.nowUTC(),
        updatedAt: TimezoneUtil.nowUTC(),
        body: body.message,
        ...(persistedButtons.length > 0 && {
          buttons: persistedButtons,
        }),
        direction: MessageDirection.OUTBOUND,
        socialType: body.source ?? SocialMediaType.WHATSAPP,
        type: body?.mediaObject?.type ?? 'text',
        ...(body?.mediaObject?.bucketKey && {
          ...{
            bucketKey: body?.mediaObject?.bucketKey,
          },
        }),
        ...(body?.mediaObject?.publicUrl && {
          ...{
            publicUrl: body?.mediaObject?.publicUrl,
          },
        }),
        ...(body?.mediaObject?.caption && { caption: body.mediaObject.caption }),
        ...(body?.mediaObject?.fileName && { filename: body.mediaObject.fileName }),
        ...(body?.mediaObject?.mimeType && { mimeType: body.mediaObject.mimeType }),
        trackingId,
        timestamp: TimezoneUtil.nowUTC(),
      } as ISocialMessage

      if (body?.testimonialMediaObject?.publicUrl) {
        saveResult.type = (body?.testimonialMediaObject?.type ?? MediaTypeEnum.video) as any
        saveResult.publicUrl = body?.testimonialMediaObject?.publicUrl
        saveResult.caption = body?.testimonialMediaObject?.body ?? ''
      }
      await this.isNeedToSendWelcomeMessage(body.socialId)
      const result = await this.socialMessageRepository.saveSocialMessage(saveResult as any)
      if (body.isTemplated && body.template) {
        await WhatsAppChatService.Instance.sendDynamicTemplateMessage({
          mobileNumber: body.socialId,
          metaConfig,
          template: body.template,
          components: resolvedComponents,
          variables: body.templateVariables ?? {},
          trackingId,
          phoneNumberId: phoneNumberId ?? phoneNumberIds[0],
          orgId: body.orgId,
          socialMessageId: result.id as any,
        })
        return
      }
      if (body?.mediaObject?.publicUrl) {
        await this.dispatchMediaMessage({
          mediaObject: body.mediaObject,
          mobileNumber: body.socialId,
          metaConfig,
          trackingId,
          orgId: body.orgId,
          phoneNumberId: phoneNumberId ?? phoneNumberIds[0],
          socialMessageId: result.id as any,
          replyToMessageId: body.messageId,
        })
        return
      }

      if (body?.testimonialMediaObject?.publicUrl) {
        await WhatsAppChatService.Instance.sendVideoToUser({
          mobileNumber: body.socialId,
          videoLinkUrl: body?.testimonialMediaObject.publicUrl,
          captionText: body?.testimonialMediaObject.body ?? '',
          metaConfig,
          trackingId,
             phoneNumberId:phoneNumberId??phoneNumberIds[0],
          orgId: body.orgId,
          socialMessageId: result.id as any,
        })
        return
      }
      if (body.message && body.message.length > 0) {
        await MetaService.Instance.sendButtonMessage(
          socialType,
          body.socialId,
          body.message,
          body?.buttons ?? [],
          metaConfig,
          trackingId,
          body.orgId,
          result.id as any,
          phoneNumberId??phoneNumberIds[0],
          body.messageId
        )
      }
    } catch (error: any) {
      loggerProvider.logger.error(`${body.trackingId}sendMessageToUser_Error`, {
        error: error.message,
        stack: error.stack,
        socialId: body.socialId,
      })
      throw error
    }
  }

  public async sendSocialMessageWithTransactions(
    body: SocialMessageRequest,
    metaConfig: IMetaAttributes,
    phoneNumberIds:string[],
    options: { session?: any } = {},
  ) {
    const trackingId = body.trackingId ?? `replyBack_${body.orgId}_${Date.now()}`
    try {
      const { contactId, socialType ,phoneNumberId} = await this.saveAndGetSocialContact(
        {
          socialId: body.socialId,
          name: body.name ?? '',
          mobileNumber: SocialMediaType.WHATSAPP === body.source ? body.socialId : '',
          socialType: body.source ?? SocialMediaType.WHATSAPP,
          lastSeen: TimezoneUtil.nowUTC(),
          createdAt: TimezoneUtil.nowUTC(),
          orgId: body.orgId,
          updatedAt: TimezoneUtil.nowUTC(),
        },
        trackingId,
        phoneNumberIds[0],
        options,
      )
      // Every templated send now goes through the unified dynamic flow.
      // For templates without stored `components`, build them on the fly from
      // legacy fields (bodyObject, buttons, headerImageUrl, imageUrl, documents).
      const resolvedComponents = body.isTemplated && body.template
        ? resolveTemplateComponents(body.template, body.bodyObject, body.buttons, body.headerImageUrl)
        : []
      // SocialMessage.buttons stays string[]: resolve labels from the components
      // we will actually send so the DB shape is stable.
      const persistedButtons = resolvedComponents.length > 0
        ? extractButtonLabels(resolvedComponents, body.templateVariables ?? {})
        : (body.buttons ?? [])
      const saveResult = {
        ...pick(body, ['orgId', 'userType', 'createdBy']),
        contactId,
        createdAt: TimezoneUtil.nowUTC(),
        updatedAt: TimezoneUtil.nowUTC(),
        body: body.message,
        ...(persistedButtons.length > 0 && {
          buttons: persistedButtons,
        }),
        direction: MessageDirection.OUTBOUND,
        socialType: body.source ?? SocialMediaType.WHATSAPP,
        type: body?.mediaObject?.type ?? 'text',
        ...(body?.mediaObject?.bucketKey && {
          ...{
            bucketKey: body?.mediaObject?.bucketKey,
          },
        }),
        ...(body?.mediaObject?.publicUrl && {
          ...{
            publicUrl: body?.mediaObject?.publicUrl,
          },
        }),
        ...(body?.mediaObject?.caption && { caption: body.mediaObject.caption }),
        ...(body?.mediaObject?.fileName && { filename: body.mediaObject.fileName }),
        ...(body?.mediaObject?.mimeType && { mimeType: body.mediaObject.mimeType }),
        trackingId,
        timestamp: TimezoneUtil.nowUTC(),
      } as ISocialMessage

      if (body?.testimonialMediaObject?.publicUrl) {
        saveResult.type = (body?.testimonialMediaObject?.type ?? MediaTypeEnum.video) as any
        saveResult.publicUrl = body?.testimonialMediaObject?.publicUrl
        saveResult.caption = body?.testimonialMediaObject?.body ?? ''
      }
      await this.isNeedToSendWelcomeMessage(body.socialId)
      const result = await this.socialMessageRepository.saveSocialMessage(saveResult as any, options)
      if (body.isTemplated && body.template) {
        await WhatsAppChatService.Instance.sendDynamicTemplateMessage({
          mobileNumber: body.socialId,
          metaConfig,
          template: body.template,
          components: resolvedComponents,
          variables: body.templateVariables ?? {},
          trackingId,
          phoneNumberId: phoneNumberId ?? phoneNumberIds[0],
          orgId: body.orgId,
          socialMessageId: result.id as any,
        })
        return
      }
      if (body?.mediaObject?.publicUrl) {
        await this.dispatchMediaMessage({
          mediaObject: body.mediaObject,
          mobileNumber: body.socialId,
          metaConfig,
          trackingId,
          orgId: body.orgId,
          phoneNumberId: phoneNumberId ?? phoneNumberIds[0],
          socialMessageId: result.id as any,
          replyToMessageId: body.messageId,
        })
        return
      }

      if (body?.testimonialMediaObject?.publicUrl) {
        await WhatsAppChatService.Instance.sendVideoToUser({
          mobileNumber: body.socialId,
          videoLinkUrl: body?.testimonialMediaObject.publicUrl,
          captionText: body?.testimonialMediaObject.body ?? '',
          metaConfig,
            phoneNumberId: phoneNumberId ?? phoneNumberIds[0],
          trackingId,
          orgId: body.orgId,
          socialMessageId: result.id as any,
        })
        return
      }
      if (body.message && body.message.length > 0) {
        await MetaService.Instance.sendButtonMessage(
          socialType,
          body.socialId,
          body.message,
          body?.buttons ?? [],
          metaConfig,
          trackingId,
          body.orgId,
          result.id as any,
        phoneNumberId??phoneNumberIds[0],
          body.messageId,
        )
      }
    } catch (error: any) {
      loggerProvider.logger.error(`${body.trackingId}sendMessageToUser_Error`, {
        error: error.message,
        stack: error.stack,
        socialId: body.socialId,
      })
      throw error
    }
  }

  public async sendMessageToUser(body: SocialMessageRequest) {
    try {
      const result = await this.getContract(body.socialId, body.orgId)

      if (!result) {
        body.source = SocialMediaType.WHATSAPP
        body.name = ''
      } else {
        body.source = result.socialType as SocialMediaType
        body.name = result.name
      }

      const orgConfig = await this.organizationConfigurationService.getOrganizationConfiguration(body.orgId)

      // Use configuration from database or fallback to environment variables
      const metaConfig: IMetaAttributes = orgConfig.metaAttributes
      await this.sendSocialMessage(body, metaConfig,orgConfig.phoneNumbersId)
    } catch (error: any) {
      loggerProvider.logger.error('sendMessageToUser_Error', {
        error: error.message,
        stack: error.stack,
        socialId: body.socialId,
        orgId: body.orgId,
      })
      throw error
    }
  }

  //
  private async getTemplateBodyParameters(templateName: string, bodyParameters: any, template?: IWhatsAppTemplate): Promise<string[]> {
    const templateDtoMap: Record<string, new () => any> = {
      [WhatsAppTemplateType.CALL_ALERT]: CallAlertBodyDto,
      [AppointmentTemplateType.FOLLOW_UP_REMINDER]: AppointmentReminderDto,
      [AppointmentTemplateType.MISSED_APPOINTMENT]: MissedAppointmentDto,
      [WhatsAppTemplateType.FEEDBACK_WHATSAPP]: PostAppointmentFeedbackDto,
    }
    if (templateDtoMap[templateName]) {
      await validateBody(templateDtoMap[templateName], bodyParameters)
    }
    if (templateName === WhatsAppTemplateType.CALL_ALERT) {
      return [bodyParameters['caller'], bodyParameters['name'], bodyParameters['purpose'], bodyParameters['time']]
    } else if (templateName === AppointmentTemplateType.FOLLOW_UP_REMINDER) {
      return [bodyParameters['username']]
    } else if (templateName === AppointmentTemplateType.MISSED_APPOINTMENT) {
      return [bodyParameters['username'], bodyParameters['appointmentType'], bodyParameters['date'], bodyParameters['time']]
    } else if (templateName === WhatsAppTemplateType.FEEDBACK_WHATSAPP) {
      return [bodyParameters['name']]
    }

    // Use configured templateParameters order from DB to extract values
    if (template?.templateParameters && template.templateParameters.length > 0 && typeof bodyParameters === 'object' && !Array.isArray(bodyParameters)) {
      return template.templateParameters.map((paramName: string) => String(bodyParameters[paramName] ?? ''))
    }

    // Dynamic fallback: extract values from bodyParameters object as ordered array
    if (typeof bodyParameters === 'object' && !Array.isArray(bodyParameters)) {
      return Object.values(bodyParameters).map((v: any) => String(v ?? ''))
    }
    if (Array.isArray(bodyParameters)) {
      return bodyParameters.map((v: any) => String(v ?? ''))
    }

    return []
  }

  public async sendTemplateMessageToUser(
    mobileNumber: string,
    templateName: string,
    orgId: string,
    bodyParameters?: any,
  ) {
    const trackingId = `template_${orgId}_${Date.now()}`
    try {
      const body = {} as any
      const config = await this.organizationConfigurationService.getOrganizationConfiguration(orgId)
      const template = config.whatsappTemplate?.[templateName]
      let finalTemplate = template
      if (!template) {
        const userInfo = await LeadService.Instance.getUserNameAndMobileNumberOfUser(
          { referenceId: mobileNumber },
          orgId,
        )
        if (!userInfo) {
          loggerProvider.logger.info(`${trackingId}_sendTemplateMessageToUser: User not found, skipping`)
          return { message: 'User not found, skipping template' }
        }
        const appointmentTemplate = config.appointmentInformation?.[userInfo.language]?.[templateName]

        if (!appointmentTemplate) {
          loggerProvider.logger.info(`${trackingId}_sendTemplateMessageToUser: Template '${templateName}' not found, skipping`)
          return { message: `Template '${templateName}' not configured, skipping` }
        }

        body['username'] = userInfo.username
        finalTemplate = appointmentTemplate
      }
      if (!finalTemplate || finalTemplate.isEnabled === false) {
        loggerProvider.logger.info(`${trackingId}_sendTemplateMessageToUser: Template '${templateName}' not found or disabled, skipping`)
        return { message: `Template '${templateName}' not configured or disabled, skipping` }
      }
      bodyParameters = { ...bodyParameters, ...body }

      const bodyParams = await this.getTemplateBodyParameters(templateName, bodyParameters, finalTemplate)

      const renderedCancelMessage = finalTemplate.messageBody
        ? replaceTemplateVariables(finalTemplate.messageBody, bodyParams)
        : Messages.SPECIAL.SEND_APPOINTMENT_CANCEL_CONFIRMATION
        await this.sendSocialMessage(
        {
          message: renderedCancelMessage,
          socialId: mobileNumber,
          source: SocialMediaType.WHATSAPP,
          orgId: config.orgId as any,
          isTemplated: true,
          bodyObject: bodyParams,
          templateVariables: ((): Record<string, string | number> => {
            const base: Record<string, string | number> = (typeof bodyParameters === 'object' && !Array.isArray(bodyParameters))
              ? { ...bodyParameters }
              : {}
            // Alias common caller-provided keys to the canonical `leadName`
            if (!base.leadName && (base.username || base.name)) {
              base.leadName = String(base.username ?? base.name ?? '')
            }
            return base
          })(),
          template: finalTemplate,
          buttons: finalTemplate.buttons,
          trackingId,
          needToAskForLead: false,
          headerImageUrl: finalTemplate.imageUrl,
        },
        config.metaAttributes,
        config.phoneNumbersId,
      )

      return { message: 'Template message sent successfully' }
    } catch (error: any) {
      loggerProvider.logger.error(`${trackingId}_sendTemplateMessageToUser_Error`, {
        error: error.message,
        stack: error.stack,
        mobileNumber,
        templateName,
        orgId,
      })
      throw error
    }
  }

  /**
   * Send a WhatsApp template message by referenceId + templateType.
   * Resolves the entity (lead/patient via getUserNameAndMobileNumberOfUser from AppointmentService),
   * fetches appointment if needed, prepares variables, and sends the template.
   */
  public async sendTemplateByReference(
    dto: SendTemplateByReferenceDto,
    userProfile: UserProfile,
  ): Promise<{ message: string }> {
    const trackingId = `templateByRef_${userProfile.orgId}_${Date.now()}`
    try {
      const { referenceId, templateType, appointmentId } = dto
      const orgId = userProfile.orgId

      // 1. Get org config and find template
      const config = await this.organizationConfigurationService.getOrganizationConfiguration(orgId)

      // 2. Resolve user info — try lead first (by _id), then patient (by _id), then lead by referenceId
      let userInfo = await LeadService.Instance.getUserNameAndMobileNumberOfUser(
        { referenceId },
        orgId,
      )

  

      if (!userInfo) {
        throw badRequest(`No lead or patient found for referenceId: ${referenceId}`)
      }

      if (!userInfo.mobileNumber) {
        throw badRequest('User does not have a mobile number')
      }

      const userLanguage = userInfo.language?.toUpperCase() || 'HINDI'

      // 3. Find the template
      let template: IWhatsAppTemplate | null = null

      // Check whatsappTemplate first (language-agnostic)
      if (config.whatsappTemplate?.[templateType]) {
        template = config.whatsappTemplate[templateType]
      }

      // Check appointmentInformation (language-specific)
      if (!template && config.appointmentInformation) {
        if (config.appointmentInformation[userLanguage]?.[templateType]) {
          template = config.appointmentInformation[userLanguage][templateType]
        }
        // Fallback: search all languages
        if (!template) {
          for (const [, templates] of Object.entries(config.appointmentInformation)) {
            if (templates[templateType]) {
              template = templates[templateType]
              break
            }
          }
        }
      }

      if (!template || template.isEnabled === false) {
        loggerProvider.logger.info(`${trackingId}_sendTemplateByReference: Template '${templateType}' not found or disabled, skipping`)
        return { message: `Template '${templateType}' not configured or disabled, skipping` }
      }

      // 4. Prepare variables — resolve appointment + doctor whenever possible so
      // ANY dynamic key (leadName, doctorName, appointmentDate, organizationAddress, etc.)
      // can be used in any template type and still resolve correctly.
      let bodyObject: string[] = []
      const mobileWithCountryCode = getMobileWithCountryCode(userInfo.mobileNumber)

      const appointmentTypes = [
        AppointmentTemplateType.BOOK_APPOINTMENT,
        AppointmentTemplateType.CANCEL_APPOINTMENT,
        AppointmentTemplateType.APPOINTMENT_REMINDER,
        AppointmentTemplateType.MISSED_APPOINTMENT,
      ]

      // Try to resolve an appointment whenever an appointmentId is provided OR
      // the template type is appointment-related (referenceId may be the apt id).
      let appointment: Awaited<ReturnType<MongoAppointmentRepository['getAppointment']>> | null = null
      const aptId = appointmentId || (appointmentTypes.includes(templateType as AppointmentTemplateType) ? referenceId : undefined)
      if (aptId) {
        appointment = await this.appointmentRepository.getAppointment({
          _id: toObjectId(aptId),
          orgId: toObjectId(orgId),
        })
        if (!appointment && appointmentId) {
          throw badRequest(`Appointment not found for id: ${appointmentId}`)
        }
      }

      let doctor: { name: string } | undefined
      if (appointment?.doctorId) {
        const d = await this.doctorsRepository.getDoctor({
          _id: toObjectId(appointment.doctorId),
          orgId: toObjectId(orgId),
        })
        if (d) doctor = { name: d.name }
      }

      const formattedDate = appointment ? moment(appointment.startDate).format('MM/DD/YYYY') : ''
      const formattedTime = appointment ? moment(appointment.startDate).format('h:mm A') : ''
      const appointmentTypeValue = appointment?.appointmentType || ''

      const templateVariables = buildTemplateVariables({
        userInfo,
        appointment: appointment
          ? { ...appointment, appointmentType: appointmentTypeValue }
          : undefined,
        doctor,
        orgAddress: config.organizationAddress?.address,
        formattedAppointmentDate: formattedDate,
        formattedAppointmentTime: formattedTime,
      })

      // bodyObject preserves the legacy positional rendering for `messageBody`
      // (for templates without `components`). Keep per-type shapes unchanged.
      if (appointmentTypes.includes(templateType as AppointmentTemplateType) && appointment) {
        if (templateType === AppointmentTemplateType.BOOK_APPOINTMENT || templateType === AppointmentTemplateType.CANCEL_APPOINTMENT) {
          bodyObject = [appointment.status || '', userInfo.username, appointmentTypeValue, formattedDate, formattedTime]
        } else if (templateType === AppointmentTemplateType.APPOINTMENT_REMINDER) {
          bodyObject = [userInfo.username, doctor?.name || '', appointmentTypeValue, formattedDate, formattedTime]
        } else if (templateType === AppointmentTemplateType.MISSED_APPOINTMENT) {
          bodyObject = [userInfo.username, appointmentTypeValue, formattedDate, formattedTime]
        }
      } else if (templateType === AppointmentTemplateType.SEND_ADDRESS) {
        bodyObject = [userInfo.username, config.organizationAddress?.address || '']
      } else if (templateType === AppointmentTemplateType.SEND_USER_NOTIFICATION_BY_ADMIN) {
        bodyObject = appointment
          ? [userInfo.username, userInfo.username, formattedDate, formattedTime]
          : []
      } else if (templateType === AppointmentTemplateType.FOLLOW_UP_REMINDER) {
        bodyObject = [userInfo.username]
      } else if (templateType === WhatsAppTemplateType.WELCOME_MESSAGE || templateType === WhatsAppTemplateType.SEND_EMAIL_WELCOME_TEMPLATE) {
        const insuranceProvider = userInfo.others || ''
        bodyObject = [userInfo.username, insuranceProvider].filter(v => v)
      } else {
        bodyObject = [userInfo.username]
      }

      // 5. Render and send
      const renderedMessage = template.messageBody
        ? replaceTemplateVariables(template.messageBody, bodyObject)
        : ''

      await this.sendSocialMessage(
        {
          message: renderedMessage,
          socialId: mobileWithCountryCode,
          source: SocialMediaType.WHATSAPP,
          orgId: orgId as any,
          userId: userProfile.userId,
          buttons: template.buttons,
          bodyObject,
          templateVariables,
          isTemplated: true,
          template,
          trackingId,
          needToAskForLead: false,
          name: userInfo.username,
          headerImageUrl: template.imageUrl,
        },
        config.metaAttributes,
        config.phoneNumbersId,
      )

      return { message: 'Template message sent successfully' }
    } catch (error: any) {
      loggerProvider.logger.error(`${trackingId}_sendTemplateByReference_Error`, {
        error: error.message,
        stack: error.stack,
        referenceId: dto.referenceId,
        templateType: dto.templateType,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

    public async replyMediaBackToUserFromAgents(body: WhatsappMediaDto, orgId: string) {
    try {
      const result = await this.s3TempKeyRepository.getS3TempKey({
        _id: toObjectId(body.keyId),
        orgId: toObjectId(orgId),
        isDelete: false,
      } as any)
      if (!result || !result?.metaData?.socialId) {
        unauthorized('invalid Id')
      }
      const orgConfig = await this.organizationConfigurationService.getOrganizationConfiguration(orgId)
      await this.s3Service.moveObject(result!.s3Key, result!.s3Key)
      const publicUrl = await this.s3Service.getPublicDownloadSignedUrl(result!.s3Key)
      const metaConfig: IMetaAttributes = orgConfig.metaAttributes
      await this.sendSocialMessage(
        {
          message: '',
          socialId: result!.metaData?.socialId ?? '',
          template: null,
          orgId,
          mediaObject: {
            bucketKey: result!.s3Key,
            publicUrl,
            type: result!.metaData!.mediaType ?? MediaTypeEnum.audio,
          },
          isTemplated: false,
          needToAskForLead: false,
        },
        metaConfig,
        orgConfig.phoneNumbersId,

      )
      await this.s3TempKeyRepository.removeS3TempKey({
        _id: toObjectId(result!.id),
      } as any)
    } catch (error: any) {
      loggerProvider.logger.error('replyMediaBackToUser_Error', {
        error: error.message,
        stack: error.stack,
      })
      throw error
    }
  }

  public async replyMediaBackToUser(
    body: WhatsappMediaDto & { mobileNumber?: string; caption?: string; userId?: any },
    orgId: string,
  ) {
    try {
      const result = await this.s3TempKeyRepository.getS3TempKey({
        _id: toObjectId(body.keyId),
        orgId: toObjectId(orgId),
        isDelete: false,
      } as any)
      if (!result) {
        unauthorized('invalid Id')
      }
      // For agent-driven flows the temp-key must already carry the socialId
      // (the user we're replying to). For staff-initiated flows the recipient
      // is supplied via the request body so we don't need it on metaData.
      const recipient = body.mobileNumber || result!.metaData?.socialId
      if (!recipient) {
        unauthorized('invalid Id')
      }
      const orgConfig = await this.organizationConfigurationService.getOrganizationConfiguration(orgId)
      // The presigned PUT signed by getPublicUploadSignedUrlAndCreateTempBucket
      // already targets the private bucket (s3Config.bucketName), which is the
      // same bucket getPublicDownloadSignedUrl reads from — no copy needed.
      const publicUrl = await this.s3Service.getPublicDownloadSignedUrl(result!.s3Key)
      const metaConfig: IMetaAttributes = orgConfig.metaAttributes
      await this.sendSocialMessage(
        {
          message: '',
          socialId: recipient!,
          template: null,
          orgId,
          ...(body.userId ? { userId: body.userId } : {}),
          mediaObject: {
            bucketKey: result!.s3Key,
            publicUrl,
            type: result!.metaData!.mediaType ?? MediaTypeEnum.audio,
            ...(body.caption ? { caption: body.caption } : {}),
            ...(result!.metaData?.fileName ? { fileName: result!.metaData.fileName } : {}),
            ...(result!.metaData?.fileType ? { mimeType: result!.metaData.fileType } : {}),
          },
          isTemplated: false,
          needToAskForLead: false,
        },
        metaConfig,
        orgConfig.phoneNumbersId,

      )
      await this.s3TempKeyRepository.removeS3TempKey({
        _id: toObjectId(result!.id),
      } as any)
    } catch (error: any) {
      loggerProvider.logger.error('replyMediaBackToUser_Error', {
        error: error.message,
        stack: error.stack,
      })
      throw error
    }
  }

  /**
   * Dispatch a media message via the WhatsApp Cloud API based on the media
   * type stored on the SocialMessage. Documents/images/videos use their own
   * payload shape; anything else falls back to audio (matches legacy behavior).
   */
  private async dispatchMediaMessage(params: {
    mediaObject: NonNullable<SocialMessageRequest['mediaObject']>
    mobileNumber: string
    metaConfig: IMetaAttributes
    trackingId: string
    orgId: string
    phoneNumberId: string
    socialMessageId: string
    replyToMessageId?: string | null
  }) {
    const { mediaObject, mobileNumber, metaConfig, trackingId, orgId, phoneNumberId, socialMessageId, replyToMessageId } = params
    const baseParams = { mobileNumber, metaConfig, trackingId, orgId, phoneNumberId, socialMessageId }
    switch (mediaObject.type) {
      case MediaTypeEnum.image:
        await WhatsAppChatService.Instance.sendImageToUser({
          ...baseParams,
          imageUrl: mediaObject.publicUrl,
          caption: mediaObject.caption,
        })
        return
      case MediaTypeEnum.video:
        await WhatsAppChatService.Instance.sendVideoToUser({
          ...baseParams,
          videoLinkUrl: mediaObject.publicUrl,
          captionText: mediaObject.caption ?? '',
        })
        return
      case MediaTypeEnum.document:
        await WhatsAppChatService.Instance.sendDocumentToUser({
          ...baseParams,
          documentUrl: mediaObject.publicUrl,
          fileName: mediaObject.fileName,
          caption: mediaObject.caption,
        })
        return
      case MediaTypeEnum.audio:
      default:
        await WhatsAppChatService.Instance.sendAudioMessageToUserWithUrl({
          ...baseParams,
          publicUrl: mediaObject.publicUrl,
          replyToMessageId: replyToMessageId ?? null,
        })
        return
    }
  }

  async downloadMediaAndUploadS3AndGetKey(
    mediaId: string,
    key: string,
    socialMediaType: SocialMediaType,
    metaConfig: IMetaAttributes,
    trackingId: string,
  ) {
    try {
      const { data, mime_type } = await MetaService.Instance.downloadMedia(
        socialMediaType,
        mediaId,
        metaConfig,
        trackingId,
      )
      await this.s3Service.streamWhatsAppMediaToS3(data, mime_type, key)
    } catch (error: any) {
      loggerProvider.logger.error(`${trackingId}downloadMediaAndUploadS3AndGetKey_Error`, {
        error: error.message,
        stack: error.stack,
        mediaId,
        key,
        socialMediaType,
      })
      throw error
    }
  }

  async getImageDownloadSignInUrl(key: string): Promise<string> {
    try {
      return await this.s3Service.getImageDownloadSignInUrl(key)
    } catch (error: any) {
      loggerProvider.logger.error('getImageDownloadSignInUrl_Error', { error: error.message, stack: error.stack, key })
      return ''
    }
  }

  async getAllMessage(
    contactId: string,
    user: UserProfile,
    queryParams: MessageQuery,
  ): Promise<PaginateDataType<ISocialMessage>> {
    try {
      const filter = {
        ...paginate({
          orderBy: 'DESC',
          sortBy: 'timestamp',
          ...queryParams,
        }),
      }
      const count = await this.socialMessageRepository.countDocuments({
        contactId: toObjectId(contactId),
        orgId: toObjectId(user.orgId),
      })
      if (count <= 0) {
        return getPaginateData<ISocialMessage>(0, queryParams.pageNumber, [])
      }
      const result = await this.socialMessageRepository.getSocialMessages(
        { contactId: toObjectId(contactId), orgId: toObjectId(user.orgId) },
        filter,
      )
      const messagesWithUrls = await Promise.all(
        result.map(async (value: any) => {
          if (value.bucketKey && ['audio', 'image', 'document'].includes(value.type)) {
            try {
              if (!value.bucketKey) {
                return { ...value, publicUrl: value.publicUrl }
              }
              const publicUrl = await this.s3Service.getPublicDownloadSignedUrl(value.bucketKey)
              return { ...value, publicUrl }
            } catch (error) {
              loggerProvider.logger.error('Failed to get signed URL for bucket key:', {
                bucketKey: value.bucketKey,
                error,
              })
              return value
            }
          }
          return value
        }),
      )

      return getPaginateData<ISocialMessage>(count, queryParams.pageNumber, messagesWithUrls)
    } catch (error: any) {
      loggerProvider.logger.error('getAllMessage_Error', {
        error: error.message,
        stack: error.stack,
      })
      throw error
    }
  }

  async isNeedToSendWelcomeMessage(mobileNumber: string): Promise<boolean> {
    try {
      const key = `${this.CACHE_KEY_PREFIX}-${mobileNumber}`
      const result = await this.redisService.get(key)
      return !result
    } catch (error: any) {
      return false
    }
  }

  public async getContract(socialId: string, orgId: string) {
    try {
      return await this.socialContactRepository.getSocialContact({
        socialId,
        orgId: toObjectId(orgId),
      })
    } catch (error: any) {
      loggerProvider.logger.error('getContract_Error', { error: error.message, stack: error.stack, socialId, orgId })
      throw error
    }
  }

  /**
   * Parse Facebook lead field data to extract lead information
   * @param fieldData - Array of field objects from Facebook lead data
   * @returns Object containing email, fullName, and phoneNumber
   */
  public parseFacebookLeadFieldData(fieldData: Array<{ name: string; values?: string[] }>): {
    email: string
    fullName: string
    phoneNumber: string
  } {
    try {
      let email = ''
      let fullName = ''
      let phoneNumber = ''

      for (const field of fieldData) {
        if (field.name === 'email' && field.values && field.values.length > 0) {
          email = field.values[0]
        } else if (field.name === 'full_name' && field.values && field.values.length > 0) {
          fullName = field.values[0]
        } else if (field.name === 'phone_number' && field.values && field.values.length > 0) {
          phoneNumber = field.values[0]
        }
      }

      return { email, fullName, phoneNumber }
    } catch (error: any) {
      loggerProvider.logger.error('parseFacebookLeadFieldData_Error', { error: error.message, stack: error.stack })
      throw error
    }
  }

  /**
   * Process Facebook Lead Generation webhook
   * @param webhookBody - The webhook request body from Facebook
   * @param orgId - Organization ID
   * @param metaConfig - Meta configuration from database
   */
  public async processFacebookLeadGenWebhook(webhookBody: any, config: IOrganizationConfiguration): Promise<void> {
    try {
      loggerProvider.logger.info(`processFacebookLeadGenWebhook orgId: `, webhookBody)
      const metaConfig = config.metaAttributes
      // Check if this is a leadgen event
      if (webhookBody.object !== 'page' || !webhookBody.entry) {
        return
      }

      for (const entry of webhookBody.entry) {
        if (!entry.changes) {
          continue
        }

        for (const change of entry.changes) {
          if (change.field !== 'leadgen') {
            continue
          }

          const leadgenId = change.value.leadgen_id
          const formId = change.value.form_id
          const leadData = await MetaService.Instance.getLeadData(leadgenId, metaConfig)
          loggerProvider.logger.info(`processFacebookLeadGenWebhook orgId:-->leadData `, leadData)
          // Parse field_data to extract lead information
          const fieldData = leadData.field_data || []
          const { email, fullName, phoneNumber } = this.parseFacebookLeadFieldData(fieldData)

          // Save lead to database
          const { isNew } = await LeadService.Instance.validateAndSaveTheLead(
            {
              name: fullName,
              email: email,
              mobileNumber: phoneNumber,
              source: LeadSource.FACEBOOK,
              leadResourceID: leadgenId,
              isValidName: true,
              notes: `Lead from Facebook Form ID: ${formId}`,
            },
            config,
          )
          if (isNew) {
            const mobileWithCountryCode = getMobileWithCountryCode(phoneNumber)
            if (config.whatsappTemplate && config.whatsappTemplate[WhatsAppTemplateType.WELCOME_MESSAGE] && config.whatsappTemplate[WhatsAppTemplateType.WELCOME_MESSAGE].isEnabled !== false) {
              const welcomeTemplate = config.whatsappTemplate[WhatsAppTemplateType.WELCOME_MESSAGE]
              const welcomeBodyObject = [fullName || ''].filter(v => v)
              await this.sendSocialMessage(
                {
                  message: welcomeTemplate.messageBody
                    ? replaceTemplateVariables(welcomeTemplate.messageBody, welcomeBodyObject)
                    : welcomeTemplate.messageBody ?? '',
                  socialId: mobileWithCountryCode,
                  source: SocialMediaType.WHATSAPP,
                  orgId: config.orgId as any,
                  isTemplated: true,
                  template: welcomeTemplate,
                  buttons: welcomeTemplate.buttons ?? [],
                  bodyObject: welcomeBodyObject,
                  templateVariables: {
                    leadName: fullName ?? '',
                  },
                  needToAskForLead: false,
                  trackingId: 'facebook_leadgen_welcome_message',
                },
                config.metaAttributes,
                config.phoneNumbersId,
              )
            }
          }
        }
      }
    } catch (error: any) {
      loggerProvider.logger.error('processFacebookLeadGenWebhook_Error', {
        error: error.message,
        stack: error.stack,
        orgId: config.orgId,
      })
      // Don't throw - we don't want to fail the webhook
    }
  }

  /**
   * Get WhatsApp message history for the last 3 months based on social ID
   * @param socialId - The WhatsApp social ID (phone number with country code)
   * @param orgId - Organization ID
   * @returns Promise<ISocialMessage[]> - Array of messages
   */
  async getWhatsAppHistoryBySocialId(socialId: string, orgId: string): Promise<ISocialMessage[]> {
    try {
      // Find the contact by socialId
      const contact = await this.socialContactRepository.getSocialContact({
        socialId,
        orgId: toObjectId(orgId),
        socialType: SocialMediaType.WHATSAPP,
      } as any)

      if (!contact) {
        loggerProvider.logger.warn(`No contact found for socialId: ${socialId}`)
        return []
      }

      // Calculate date 3 months ago
      const endDate = TimezoneUtil.nowUTC()
      const startDate = TimezoneUtil.nowUTC()
      startDate.setMonth(startDate.getMonth() - 3)

      // Get messages from the last 3 months
      const messages = await this.socialMessageRepository.getSocialMessages({
        contactId: contact.contactId,
        orgId: toObjectId(orgId),
        timestamp: { $gte: startDate, $lte: endDate },
      } as any)

      return messages as any
    } catch (error: any) {
      loggerProvider.logger.error('getWhatsAppHistoryBySocialId_Error', {
        error: error.message,
        stack: error.stack,
        socialId,
        orgId,
      })
      throw error
    }
  }

  async setCaseDataForUser(mobileNumber: string, updateTime: string) {
    try {
      const key = `${this.CACHE_KEY_PREFIX}-${mobileNumber}`

      await this.redisService.del(key)
      await this.redisService.set(key, updateTime, this.CACHE_TTL)
    } catch (error) {
      loggerProvider.logger.error('getInstance_Error', error)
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
