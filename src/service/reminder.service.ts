import { UserProfile } from '../typings'
import { isNil, notFoundData } from '../utils'
import { MongoReminderRepository, MongoLeadRepository, MongoAppointmentRepository, toObjectId } from '@anantai/common'
import { LoggerProvider } from '../provider/logger.provider'
import { OrganizationConfigurationService } from './organizationConfiguration.service'
import { NotificationService } from './notification.service'
import { CreateReminderDto, GetRemindersQueryDto, SetRemindersDto, UpdateReminderDto } from '../dto/ReminderDto'

const loggerProvider = LoggerProvider.Instance

export class ReminderService {
  private static instance: ReminderService
  private readonly reminderRepository: MongoReminderRepository
  private readonly leadRepository: MongoLeadRepository
  private readonly organizationConfigurationService: OrganizationConfigurationService
  private readonly appointmentRepository: MongoAppointmentRepository

  constructor() {
    this.reminderRepository = new MongoReminderRepository()
    this.leadRepository = new MongoLeadRepository()
    this.appointmentRepository = new MongoAppointmentRepository()
    this.organizationConfigurationService = OrganizationConfigurationService.Instance
  }

  async createReminder(
    data: CreateReminderDto,
    userProfile: UserProfile,
  ): Promise<{ message: string; reminderIds: string[] }> {
    try {
      // Fetch appointment to derive leadId and dates
      const appointment = await this.appointmentRepository.getAppointment({
        _id: toObjectId(data.appointmentId),
        orgId: toObjectId(userProfile.orgId),
      })
      if (!appointment) throw notFoundData('Appointment not found')

      const leadId = (appointment as any).leadId
      const startDate = new Date(appointment.startDate)
      const endDate = new Date(appointment.endDate)

      const reminderIds: string[] = []

      for (const item of data.reminders) {
        const offsetMs = item.minutes * 60 * 1000
        const isPostReminder = item.direction === 'AFTER' || item.direction === 'POST'
        const reminderDate = isPostReminder
          ? new Date(endDate.getTime() + offsetMs)
          : new Date(startDate.getTime() - offsetMs)

        const reminder = await this.reminderRepository.saveReminder({
          orgId: toObjectId(userProfile.orgId),
          leadId: leadId ? toObjectId(leadId) : undefined,
          appointmentId: toObjectId(data.appointmentId),
          createdByUserId: toObjectId(userProfile.userId),
          reminderDate,
          reminderType: item.type,
          reminderDirection: item.direction,
          offsetMinutes: item.minutes,
          message: item.message,
          status: 'PENDING',
          isSent: false,
          isDelete: false,
        } as any)
        reminderIds.push((reminder as any)._id?.toString())
      }

      return { message: `${reminderIds.length} reminder(s) created successfully`, reminderIds }
    } catch (error: any) {
      loggerProvider.logger.error('createReminder_Error', {
        error: error.message,
        stack: error.stack,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  async updateReminder(
    reminderId: string,
    data: UpdateReminderDto,
    userProfile: UserProfile,
  ): Promise<{ message: string }> {
    try {
      const reminder = await this.reminderRepository.getReminder({
        _id: toObjectId(reminderId),
        orgId: toObjectId(userProfile.orgId),
        isDelete: false,
      })
      if (!reminder) throw notFoundData('Reminder not found')

      const updateData: any = {}
      if (data.reminderDate) updateData.reminderDate = new Date(data.reminderDate)
      if (data.reminderType) updateData.reminderType = data.reminderType
      if (data.reminderDirection) updateData.reminderDirection = data.reminderDirection
      if (data.offsetMinutes) updateData.offsetMinutes = data.offsetMinutes
      if (data.message !== undefined) updateData.message = data.message
      if (data.status) updateData.status = data.status

      await this.reminderRepository.updateReminder(
        { _id: toObjectId(reminderId) },
        updateData,
      )

      return { message: 'Reminder updated successfully' }
    } catch (error: any) {
      loggerProvider.logger.error('updateReminder_Error', {
        error: error.message,
        stack: error.stack,
        reminderId,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  /**
   * Set reminders — cancels all existing PENDING reminders for the lead/appointment,
   * then creates the new set. This allows the user to replace their reminder config.
   */
  async setReminders(
    data: SetRemindersDto,
    userProfile: UserProfile,
  ): Promise<{ message: string; reminderIds: string[]; cancelledCount: number }> {
    try {
      // Fetch appointment to derive leadId and dates
      const appointment = await this.appointmentRepository.getAppointment({
        _id: toObjectId(data.appointmentId),
        orgId: toObjectId(userProfile.orgId),
      })
      if (!appointment) throw notFoundData('Appointment not found')

      const leadId = (appointment as any).leadId
      const startDate = new Date(appointment.startDate)
      const endDate = new Date(appointment.endDate)

      // Cancel existing pending reminders for this appointment
      const cancelFilter: any = {
        appointmentId: toObjectId(data.appointmentId),
        orgId: toObjectId(userProfile.orgId),
        status: 'PENDING',
      }

      const cancelResult = await this.reminderRepository.updateReminder(cancelFilter, { status: 'CANCELLED' })

      // Create new reminders
      const reminderIds: string[] = []
      for (const item of data.reminders) {
        const offsetMs = item.minutes * 60 * 1000
        const isPostReminder = item.direction === 'AFTER' || item.direction === 'POST'
        const reminderDate = isPostReminder
          ? new Date(endDate.getTime() + offsetMs)
          : new Date(startDate.getTime() - offsetMs)

        const reminder = await this.reminderRepository.saveReminder({
          orgId: toObjectId(userProfile.orgId),
          leadId: leadId ? toObjectId(leadId) : undefined,
          appointmentId: toObjectId(data.appointmentId),
          createdByUserId: toObjectId(userProfile.userId),
          reminderDate,
          reminderType: item.type,
          reminderDirection: item.direction,
          offsetMinutes: item.minutes,
          message: item.message,
          status: 'PENDING',
          isSent: false,
          isDelete: false,
        } as any)
        reminderIds.push((reminder as any)._id?.toString())
      }

      return {
        message: `${reminderIds.length} reminder(s) set successfully`,
        reminderIds,
        cancelledCount: cancelResult.modifiedCount || 0,
      }
    } catch (error: any) {
      loggerProvider.logger.error('setReminders_Error', {
        error: error.message,
        stack: error.stack,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  async cancelReminder(
    reminderId: string,
    userProfile: UserProfile,
  ): Promise<{ message: string }> {
    try {
      const reminder = await this.reminderRepository.getReminder({
        _id: toObjectId(reminderId),
        orgId: toObjectId(userProfile.orgId),
        status: 'PENDING',
        isDelete: false,
      })
      if (!reminder) throw notFoundData('Pending reminder not found')

      await this.reminderRepository.updateReminder(
        { _id: toObjectId(reminderId) },
        { status: 'CANCELLED' },
      )

      return { message: 'Reminder cancelled successfully' }
    } catch (error: any) {
      loggerProvider.logger.error('cancelReminder_Error', {
        error: error.message,
        stack: error.stack,
        reminderId,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  async getReminder(reminderId: string, userProfile: UserProfile): Promise<any> {
    try {
      const reminders = await this.reminderRepository.getRemindersWithDetails({
        _id: toObjectId(reminderId),
        orgId: toObjectId(userProfile.orgId),
        isDelete: false,
      })
      if (!reminders.length) throw notFoundData('Reminder not found')
      return reminders[0]
    } catch (error: any) {
      loggerProvider.logger.error('getReminder_Error', {
        error: error.message,
        stack: error.stack,
        reminderId,
      })
      throw error
    }
  }

  async getReminders(
    query: GetRemindersQueryDto,
    userProfile: UserProfile,
  ): Promise<{ data: any[]; total: number }> {
    try {
      const filter: any = { orgId: toObjectId(userProfile.orgId), isDelete: false }
      if (query.leadId) filter.leadId = toObjectId(query.leadId)
      if (query.appointmentId) filter.appointmentId = toObjectId(query.appointmentId)
      if (query.status) filter.status = query.status
      if (query.reminderType) filter.reminderType = query.reminderType
      if (query.reminderDirection) filter.reminderDirection = query.reminderDirection

      const [data, total] = await Promise.all([
        this.reminderRepository.getRemindersWithDetails(filter, {
          skip: query.skip || 0,
          limit: query.limit || 25,
        }),
        this.reminderRepository.countDocuments(filter),
      ])

      return { data, total }
    } catch (error: any) {
      loggerProvider.logger.error('getReminders_Error', {
        error: error.message,
        stack: error.stack,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  /**
   * Cancel all pending reminders for a specific appointment.
   * Called when appointment is cancelled, completed, or rescheduled.
   */
  async cancelRemindersByAppointmentId(
    appointmentId: string,
    orgId: string,
    options: { session?: any } = {},
  ): Promise<{ modifiedCount: number }> {
    try {
      const result = await this.reminderRepository.updateReminder(
        {
          appointmentId: toObjectId(appointmentId),
          orgId: toObjectId(orgId),
          status: 'PENDING',
        },
        { status: 'CANCELLED' },
        options,
      )

      loggerProvider.logger.info('cancelRemindersByAppointmentId', {
        appointmentId,
        orgId,
        modifiedCount: result.modifiedCount,
      })

      return result
    } catch (error: any) {
      loggerProvider.logger.error('cancelRemindersByAppointmentId_Error', {
        error: error.message,
        stack: error.stack,
        appointmentId,
        orgId,
      })
      throw error
    }
  }

  /**
   * Auto-create reminders when an appointment is booked.
   * Uses org reminderConfig to determine what reminders to create.
   * Creates one reminder per schedule × reminderType.
   *
   * Schedule direction:
   *   BEFORE → reminderDate = startDate - offsetMinutes
   *   AFTER  → reminderDate = endDate + offsetMinutes
   */
  async createAutoReminders(
    appointmentId: string,
    leadId: string,
    startDate: Date,
    endDate: Date,
    orgId: string,
    createdByUserId: string,
  ): Promise<void> {
    try {
      const orgConfig = await this.organizationConfigurationService.getOrganizationConfiguration(orgId)
      const reminderConfig = (orgConfig as any)?.reminderConfig

      if (!reminderConfig || !reminderConfig.autoReminderEnabled) {
        return
      }

      const schedules = reminderConfig.defaultReminderSchedules || []

      for (const schedule of schedules) {
        if (!schedule.isEnabled) continue

        const direction = schedule.direction || 'BEFORE'
        const reminderType = schedule.type || 'WHATSAPP'
        const offsetMs = (schedule.offsetMinutes || 30) * 60 * 1000
        const isPostReminder = direction === 'AFTER' || direction === 'POST'
        let reminderDate: Date

        if (isPostReminder) {
          reminderDate = new Date(endDate.getTime() + offsetMs)
        } else {
          reminderDate = new Date(startDate.getTime() - offsetMs)
        }

        // Don't create reminders in the past
        if (reminderDate <= new Date()) continue

        await this.reminderRepository.saveReminder({
          orgId: toObjectId(orgId),
          leadId: toObjectId(leadId),
          appointmentId: toObjectId(appointmentId),
          createdByUserId: toObjectId(createdByUserId),
          reminderDate,
          reminderType,
          reminderDirection: direction,
          offsetMinutes: schedule.offsetMinutes || 30,
          message: schedule.message || `Appointment reminder - ${schedule.offsetMinutes} min ${direction.toLowerCase()} via ${reminderType}`,
          status: 'PENDING',
          isSent: false,
          isDelete: false,
        } as any)
      }

      loggerProvider.logger.info('createAutoReminders', {
        appointmentId,
        leadId,
        orgId,
        schedulesCount: schedules.filter((s: any) => s.isEnabled).length,
      })
    } catch (error: any) {
      // Don't throw — auto-reminders failing should not block appointment creation
      loggerProvider.logger.error('createAutoReminders_Error', {
        error: error.message,
        stack: error.stack,
        appointmentId,
        orgId,
      })
    }
  }

  /**
   * Send a specific reminder (called by MongoDB trigger).
   * For WHATSAPP: delegates to AppointmentService.sendReminderByAppointmentId
   * For EMAIL: sends email notification
   * For CALL: currently logs (will be implemented later)
   */
  async sendReminder(
    reminderId: string,
    reminderType: string,
  ): Promise<{ message: string }> {
    loggerProvider.logger.info('sendReminder_start', { reminderId, requestedType: reminderType })
    try {
      const reminder = await this.reminderRepository.getReminder({
        _id: toObjectId(reminderId),
        status: 'PENDING',
        isDelete: false,
      })
      if (!reminder) {
        loggerProvider.logger.warn('sendReminder_reminderNotFound', { reminderId })
        throw notFoundData('Pending reminder not found')
      }

      const orgId = (reminder as any).orgId?.toString()
      const appointmentId = (reminder as any).appointmentId?.toString()
      const storedType = (reminder as any).reminderType as string | undefined

      // Fall back to stored reminderType when body is missing/empty so the
      // dispatch branches don't silently skip.
      const effectiveType = (reminderType || storedType || '').toUpperCase()

      loggerProvider.logger.info('sendReminder_reminderLoaded', {
        reminderId,
        orgId,
        appointmentId,
        leadId: (reminder as any).leadId?.toString(),
        storedType,
        requestedType: reminderType,
        effectiveType,
      })

      // If linked to an appointment, verify it's still PENDING
      if (appointmentId) {
        const appointment = await this.appointmentRepository.getAppointment({
          _id: toObjectId(appointmentId),
          status: 'PENDING',
        })
        if (!appointment) {
          loggerProvider.logger.warn('sendReminder_appointmentNotPending', {
            reminderId,
            appointmentId,
            action: 'cancelling reminder',
          })
          await this.reminderRepository.updateReminder(
            { _id: toObjectId(reminderId) },
            { status: 'CANCELLED' },
          )
          return { message: 'Reminder cancelled — appointment is no longer pending' }
        }
      }

      const lead = await this.leadRepository.getLead({
        _id: toObjectId((reminder as any).leadId),
        orgId: toObjectId(orgId),
      })
      if (!lead) {
        loggerProvider.logger.warn('sendReminder_leadNotFound', {
          reminderId,
          leadId: (reminder as any).leadId?.toString(),
          orgId,
          action: 'cancelling reminder',
        })
        await this.reminderRepository.updateReminder(
          { _id: toObjectId(reminderId) },
          { status: 'CANCELLED' },
        )
        return { message: 'Reminder cancelled — lead not found' }
      }

      let dispatched = false
      let dispatchReason: string | undefined

      if (effectiveType === 'WHATSAPP' && appointmentId) {
        const reminderDirection = ((reminder as any).reminderDirection || 'BEFORE') as string
        loggerProvider.logger.info('sendReminder_dispatchWhatsapp', { reminderId, appointmentId, reminderDirection })
        const { AppointmentService } = require('./appointment.service')
        const result = await AppointmentService.Instance.sendReminderByAppointmentId(
          appointmentId,
          0,
          reminderDirection,
        )
        loggerProvider.logger.info('sendReminder_whatsappResult', { reminderId, appointmentId, result })
        dispatched = true
      } else if (effectiveType === 'WHATSAPP' && !appointmentId) {
        dispatchReason = 'WHATSAPP requested but reminder has no appointmentId'
        loggerProvider.logger.warn('sendReminder_whatsappMissingAppointment', { reminderId })
      } else if (effectiveType === 'EMAIL') {
        const leadEmail = (lead as any).email
        if (leadEmail) {
          loggerProvider.logger.info('sendReminder_dispatchEmail', { reminderId, leadEmail })
          await NotificationService.Instance.sendEmailWithAttachment({
            email: leadEmail,
            subject: 'Appointment Reminder',
            html: (reminder as any).message || 'You have an upcoming appointment. Please don\'t forget to attend.',
            attachments: [],
          })
          dispatched = true
        } else {
          dispatchReason = 'EMAIL requested but lead has no email'
          loggerProvider.logger.warn('sendReminder_emailMissingLeadEmail', { reminderId, leadId: (lead as any)._id?.toString() })
        }
      } else if (effectiveType === 'CALL') {
        dispatchReason = 'CALL reminders are not yet implemented'
        loggerProvider.logger.info('sendReminder_CALL_skipped', { reminderId, message: dispatchReason })
      } else {
        dispatchReason = `Unknown or missing reminderType (requested='${reminderType}', stored='${storedType}')`
        loggerProvider.logger.warn('sendReminder_unknownType', { reminderId, requestedType: reminderType, storedType })
      }

      // Mark reminder as COMPLETED and track send details
      await this.reminderRepository.updateReminder(
        { _id: toObjectId(reminderId) },
        { status: 'COMPLETED', isSent: true, sentAt: new Date(), sentVia: effectiveType || storedType },
      )

      loggerProvider.logger.info('sendReminder_done', {
        reminderId,
        effectiveType,
        dispatched,
        dispatchReason,
      })

      return {
        message: dispatched
          ? `Reminder sent via ${effectiveType}`
          : `Reminder marked complete but not dispatched — ${dispatchReason}`,
      }
    } catch (error: any) {
      loggerProvider.logger.error('sendReminder_Error', {
        error: error.message,
        stack: error.stack,
        reminderId,
        reminderType,
      })
      throw error
    }
  }

  public static get Instance() {
    if (isNil(this.instance)) this.instance = new this()
    return this.instance
  }
}
