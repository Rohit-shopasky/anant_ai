import {
  ActivityType,
  AppointmentMode,
  AppointmentStatus,
  AppointmentTemplateType,
  DoctorAppointmentEmailRequest,
  IAppointments,
  IAppointmentUserInfo,
  IOrganizationConfiguration,
  IWhatsAppTemplate,
  Language,
  LeadStatus,
  MediaTypeEnum,
  SocialMediaType,
  TemplateName,
  UserProfile,
  WhatsAppTemplateType,
} from '../typings'
import { badRequest, generateJitsiMeetingLink, gteOperator, isNil, notFoundData } from '../utils'
import { replaceTemplateVariables } from '../utils/templateUtils'
import { buildTemplateVariables } from '../utils/whatsAppTemplate'
import { TimezoneUtil } from '../utils/timezone.util'
import {
  MongoAppointmentRepository,
  MongoLeadRepository,
  MongoPatientRepository,
  MongoDoctorRepository,
  toObjectId,
} from '@anantai/common'
import { LoggerProvider } from '../provider/logger.provider'
import { ActivityService } from './activity.service'
import { Transactional } from '@anantai/common'
import { get, omit, pick } from 'lodash'
import { envConfig } from '../config'
import { AddActivityDto, GetAppointmentQueryDto } from '../dto'
import moment from 'moment-timezone'
import { OrganizationConfigurationService } from './organizationConfiguration.service'
import { SocialService } from './social.service'
import { Messages } from '../constants'
import { NotificationService } from './notification.service'
import { EmailTemplateService } from './email/emailTemplate.service'
import { CalendarUtil } from '../utils/calendar.util'
import { ReminderService } from './reminder.service'

const loggerProvider = LoggerProvider.Instance
export class AppointmentService {
  private static instance: AppointmentService
  private readonly appointmentsRepository: MongoAppointmentRepository
  private readonly organizationConfigurationService: OrganizationConfigurationService
  private readonly leadsRepository: MongoLeadRepository
  private readonly patientsRepository: MongoPatientRepository
  private readonly doctorsRepository: MongoDoctorRepository

  constructor() {
    this.appointmentsRepository = new MongoAppointmentRepository()
    this.leadsRepository = new MongoLeadRepository()
    this.patientsRepository = new MongoPatientRepository()
    this.doctorsRepository = new MongoDoctorRepository()
    this.organizationConfigurationService = OrganizationConfigurationService.Instance
  }

  /**
   * Find existing PENDING appointment for a lead (by leadId or referenceId).
   * Used by email flow to enforce single active appointment per lead.
   */
  async getExistingPendingAppointmentForLead(leadId: string, orgId: string): Promise<IAppointments | null> {
    try {
      return (await this.appointmentsRepository.getAppointment({
        leadId: toObjectId(leadId),
        orgId: toObjectId(orgId),
        status: AppointmentStatus.PENDING,
      })) as any
    } catch (error: any) {
      loggerProvider.logger.error('getExistingPendingAppointmentForLead_Error', {
        error: error.message,
        stack: error.stack,
        leadId,
        orgId,
      })
      return null
    }
  }

  async saveAppointmentForSuperAdmin(appointment: Omit<IAppointments, 'appointmentId'>): Promise<{ message: string }> {
    try {
      const meetingLink = this.generateMeetingLinkIfNeeded(appointment.appointmentMode)
      const appointmentToSave = {
        ...appointment,
        ...(meetingLink ? { meetingLink } : {}),
      }
      await this.appointmentsRepository.saveAppointment(appointmentToSave as any)

      return { message: 'Appointment saved successfully by super admin' }
    } catch (error: any) {
      loggerProvider.logger.error('saveAppointmentForSuperAdmin_Error', {
        error: error.message,
        stack: error.stack,
        orgId: appointment.orgId,
      })
      throw error
    }
  }

  async saveAppointments(
    appointment: Omit<IAppointments, 'appointmentId'>,
    userProfile: UserProfile,
  ): Promise<{ message: string }> {
    try {
      await this.checkHospitalStatus(appointment.startDate, userProfile.orgId)
      // OPD walk-ins are uncapped — any number of patients can share a slot.
      const isOpd = appointment.appointmentType === 'OPD'
      // Check for overlapping appointments (skipped for OPD)
      if (!isOpd) {
        const overlapQuery: any = { orgId: toObjectId(userProfile.orgId), status: AppointmentStatus.PENDING }
        if (appointment.doctorId) {
          overlapQuery.doctorId = toObjectId(appointment.doctorId)
        }
        const count = await this.appointmentsRepository.getOverLappingAppointmentCount(
          overlapQuery,
          appointment.startDate,
          appointment.endDate,
        )
        if (count > 0) throw badRequest('This slot is not available, please try another slot')
      }

      const userInfo = await this.getUserNameAndMobileNumberOfUser(
        pick(appointment, ['leadId', 'patientId', 'referenceId']),
        userProfile.orgId,
      )
      if (!userInfo) {
        throw badRequest(`Invalid request`)
      }
      if (userInfo.status === LeadStatus.DEACTIVATED) {
        return { message: 'Cannot schedule appointment for deactivated lead' }
      }

      // Check if patient/lead already has an appointment in this time slot
      const patientOverlapQuery: any = {
        orgId: toObjectId(userProfile.orgId),
        status: AppointmentStatus.PENDING,
      }
      if (userInfo.referenceId) {
        patientOverlapQuery.referenceId = userInfo.referenceId
      } else if (appointment.leadId) {
        patientOverlapQuery.leadId = toObjectId(appointment.leadId)
      } else if (appointment.patientId) {
        patientOverlapQuery.patientId = toObjectId(appointment.patientId)
      }
      const patientOverlapCount = await this.appointmentsRepository.getOverLappingAppointmentCount(
        patientOverlapQuery,
        appointment.startDate,
        appointment.endDate,
      )
      if (patientOverlapCount > 0) throw badRequest('Patient already has an appointment during this time slot')

      return await this.saveAppointmentsInDB(
        {
          ...omit(appointment, 'appointmentId'),
          ...pick(userInfo, ['leadId', 'referenceId']),
        },
        userProfile,
        userInfo,
      )
    } catch (error: any) {
      loggerProvider.logger.error('saveAppointments_Error', {
        error: error.message,
        stack: error.stack,
        leadId: appointment.leadId,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  async updateAppointmentsByApi(
    appointmentId: string,
    appointment: Omit<IAppointments, 'appointmentId'>,
    userProfile: UserProfile,
  ): Promise<{ message: string }> {
    try {
      const result = await this.appointmentsRepository.getAppointment({
        _id: toObjectId(appointmentId),
        orgId: toObjectId(userProfile.orgId),
        status: AppointmentStatus.PENDING,
      })
      if (!result) {
        throw badRequest('Appointment not found or already completed')
      }

      const startDate = appointment.startDate ?? result.startDate
      const endDate = appointment.endDate ?? result.endDate
      await this.checkHospitalStatus(startDate, userProfile.orgId)
      // OPD walk-ins are uncapped — any number of patients can share a slot.
      const effectiveType = appointment.appointmentType ?? (result as any).appointmentType
      const isOpd = effectiveType === 'OPD'
      if (!isOpd) {
        const overlapQuery: any = { orgId: toObjectId(userProfile.orgId), status: AppointmentStatus.PENDING }
        overlapQuery._id = { $ne: toObjectId(appointmentId) }
        if (appointment.doctorId) {
          overlapQuery.doctorId = toObjectId(appointment.doctorId)
        }
        const count = await this.appointmentsRepository.getOverLappingAppointmentCount(overlapQuery, startDate, endDate)
        if (count > 0) throw badRequest('This slot is not available, please try another slot')
      }

      // Resolve the user from the SAVED record's leadId/patientId — never
      // re-resolve by mobileNumber. A lead and a patient can share a mobile;
      // the referenceId fallback would silently flip a patient appointment
      // into the lead branch (wrong notifications, wrong username).
      const userInfo = await this.getUserNameAndMobileNumberOfUser(
        {
          leadId: (result as any).leadId?.toString(),
          patientId: (result as any).patientId?.toString(),
          referenceId: result.referenceId,
        },
        userProfile.orgId,
      )

      if (!userInfo) {
        throw badRequest(`Invalid request`)
      }

      // Check if patient/lead already has an appointment in this time slot.
      // Scope by leadId/patientId (entity-specific) instead of referenceId
      // so a shared mobile between a lead and a patient doesn't cross-block.
      const patientOverlapQuery: any = {
        orgId: toObjectId(userProfile.orgId),
        status: AppointmentStatus.PENDING,
        _id: { $ne: toObjectId(appointmentId) },
      }
      if ((result as any).patientId) {
        patientOverlapQuery.patientId = toObjectId((result as any).patientId.toString())
      } else if ((result as any).leadId) {
        patientOverlapQuery.leadId = toObjectId((result as any).leadId.toString())
      } else if (result.referenceId) {
        patientOverlapQuery.referenceId = result.referenceId
      }
      const patientOverlapCount = await this.appointmentsRepository.getOverLappingAppointmentCount(
        patientOverlapQuery,
        startDate,
        endDate,
      )
      if (patientOverlapCount > 0) throw badRequest('Patient already has an appointment during this time slot')

      return await this.updateAppointments(appointment, userProfile, result as any, userInfo)
    } catch (error: any) {
      loggerProvider.logger.error('saveAppointments_Error', {
        error: error.message,
        stack: error.stack,
        leadId: appointment.leadId,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  async reScheduleAppointments(
    appointment: Omit<IAppointments, 'appointmentId'> & { appointmentId?: string },
    userProfile: UserProfile,
  ): Promise<{ message: string }> {
    try {
      await this.checkHospitalStatus(appointment.startDate, userProfile.orgId)
      // Check for overlapping appointments

      const userInfo = await this.getUserNameAndMobileNumberOfUser(
        pick(appointment, ['leadId', 'patientId', 'referenceId']),
        userProfile.orgId,
      )
      if (!userInfo) {
        throw badRequest(`Invalid request`)
      }
      if (userInfo.status === LeadStatus.DEACTIVATED) {
        return { message: 'Cannot schedule appointment for deactivated lead' }
      }

      const result = await this.appointmentsRepository.getAppointment({
        ...pick(appointment, ['appointmentId', 'referenceId']),
        ...pick(userInfo, ['leadId', 'referenceId']),
        orgId: toObjectId(userProfile.orgId),
        status: AppointmentStatus.PENDING,
      } as any)
      // OPD walk-ins are uncapped — any number of patients can share a slot.
      const effectiveType = appointment.appointmentType ?? (result as any)?.appointmentType
      const isOpd = effectiveType === 'OPD'
      if (!isOpd) {
        const overlapQuery: any = { orgId: toObjectId(userProfile.orgId), status: AppointmentStatus.PENDING }
        if (result && (result as any).appointmentId) {
          overlapQuery._id = { $ne: (result as any).appointmentId }
        }
        if (appointment.doctorId) {
          overlapQuery.doctorId = toObjectId(appointment.doctorId)
        }
        const count = await this.appointmentsRepository.getOverLappingAppointmentCount(
          overlapQuery,
          appointment.startDate,
          appointment.endDate,
        )
        if (count > 0) throw badRequest('This slot is not available, please try another slot')
      }

      // Check if patient/lead already has an appointment in this time slot
      const patientOverlapQuery: any = {
        orgId: toObjectId(userProfile.orgId),
        status: AppointmentStatus.PENDING,
      }
      if (result && (result as any).appointmentId) {
        patientOverlapQuery._id = { $ne: (result as any).appointmentId }
      }
      if (userInfo.referenceId) {
        patientOverlapQuery.referenceId = userInfo.referenceId
      } else if (appointment.leadId) {
        patientOverlapQuery.leadId = toObjectId(appointment.leadId)
      }
      const patientOverlapCount = await this.appointmentsRepository.getOverLappingAppointmentCount(
        patientOverlapQuery,
        appointment.startDate,
        appointment.endDate,
      )
      if (patientOverlapCount > 0) throw badRequest('Patient already has an appointment during this time slot')

      if (!result) {
        return await this.saveAppointmentsInDB(
          { ...omit(appointment, 'appointmentId'), ...pick(userInfo, ['leadId', 'referenceId']) },
          userProfile,
          userInfo,
        )
      } else {
        return await this.updateAppointments(appointment, userProfile, result as any, userInfo)
      }
    } catch (error: any) {
      loggerProvider.logger.error('reScheduleAppointments_Error', {
        error: error.message,
        stack: error.stack,
        appointmentId: appointment.appointmentId,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  async getUserNameAndMobileNumberOfUser(
    {
      leadId,
      referenceId,
      patientId,
    }: {
      referenceId?: string
      leadId?: string
      patientId?: string
    },
    orgId: string,
  ): Promise<IAppointmentUserInfo | null> {
    const orgConfig = await this.organizationConfigurationService.getOrganizationConfiguration(orgId)
    const orgDefaultLanguage = ((orgConfig as any)?.defaultLanguage as string) || Language.HINDI

    if (patientId) {
      const patient = await this.patientsRepository.getSinglePatient({
        _id: toObjectId(patientId),
        orgId: toObjectId(orgId),
      } as any)
      if (patient) {
        return {
          mobileNumber: patient.mobileNumber,
          username: patient.name,
          email: (patient as any).email,
          status: LeadStatus.NEW,
          referenceId: patient.mobileNumber ?? referenceId ?? '',
          language: orgDefaultLanguage,
        } as any
      }
    }

    const patient = await this.patientsRepository.getSinglePatient({ referenceId, orgId: toObjectId(orgId) })
    if (patient) {
      return {
        mobileNumber: patient.mobileNumber,
        username: patient.name,
        email: (patient as any).email,
        status: LeadStatus.NEW,
        referenceId: patient.mobileNumber ?? referenceId ?? '',
        language: orgDefaultLanguage,
      } as any
    }

    if (leadId) {
      const leadData = await this.leadsRepository.getLead({ _id: toObjectId(leadId), orgId: toObjectId(orgId) })
      if (leadData) {
        return {
          mobileNumber: leadData.mobileNumber,
          username: leadData.name,
          email: (leadData as any).email,
          status: leadData.status as any,
          leadId: leadData.leadId as any,
          referenceId: leadData.mobileNumber ?? leadData.referenceId ?? '',
          language: leadData?.language?.toUpperCase() ?? orgDefaultLanguage,
        } as any
      }
    } else if (referenceId) {
      const leadData = await this.leadsRepository.getLead({ referenceId, orgId: toObjectId(orgId) })
      if (leadData) {
        return {
          mobileNumber: leadData.mobileNumber,
          username: leadData.name,
          email: (leadData as any).email,
          status: leadData.status as any,
          leadId: leadData.leadId as any,
          referenceId: leadData.mobileNumber ?? leadData.referenceId ?? '',
          language: leadData?.language?.toUpperCase() ?? orgDefaultLanguage,
        } as any
      }
      // Patient fallback — referenceId is the mobileNumber. Without this,
      // patient-only appointments (no matching lead) fail to resolve and
      // notifications/activity log skip.
      const patient = await this.patientsRepository.getSinglePatient({
        mobileNumber: referenceId,
        orgId: toObjectId(orgId),
      } as any)
      if (patient) {
        return {
          mobileNumber: patient.mobileNumber,
          username: patient.name,
          email: (patient as any).email,
          status: LeadStatus.NEW,
          referenceId: patient.mobileNumber ?? referenceId ?? '',
          language: orgDefaultLanguage,
        } as any
      }
    }
    return null
  }

  formatTime(hour: number) {
    try {
      const period = hour >= 12 ? 'PM' : 'AM'
      const h = hour % 12 || 12
      return `${h}:00 ${period}`
    } catch (error: any) {
      loggerProvider.logger.error('formatTime_Error', { error: error.message, stack: error.stack, hour })
      throw error
    }
  }
  async checkHospitalStatus(dateUTC: Date, orgId: string): Promise<void> {
    try {
      const dateIST = moment.utc(dateUTC).tz('Asia/Kolkata')
      const nowIST = moment().tz('Asia/Kolkata')

      if (dateIST.isBefore(nowIST)) {
        throw badRequest(`You can't book an appointment in the past.`)
      }

      const day = dateIST.day()
      const hour = dateIST.hour() + dateIST.minute() / 60
      const config = await this.organizationConfigurationService.getOrganizationConfiguration(orgId)
      const daySchedules = get(config.workingHours, `days.${day}`, [])

      if (!Array.isArray(daySchedules) || daySchedules.length === 0) {
        const isToday = dateIST.isSame(nowIST, 'day')
        const isTomorrow = dateIST.isSame(nowIST.clone().add(1, 'day'), 'day')
        if (isToday) throw badRequest(`Hospital is closed today.`)
        else if (isTomorrow) throw badRequest(`Hospital is closed tomorrow.`)
        else throw badRequest(`Hospital is closed on ${dateIST.format('DD MMM YYYY')}.`)
      }

      // Check if the hour falls within any of the open intervals
      const isWithinWorkingHours = daySchedules.some((schedule: any) => {
        const start = parseFloat(schedule.startTime)
        const end = parseFloat(schedule.endTime)
        return hour >= start && hour < end
      })

      if (!isWithinWorkingHours) {
        const formattedSlots = daySchedules
          .map((s: any) => `${this.formatTime(s.startTime)} - ${this.formatTime(s.endTime)}`)
          .join(', ')
        throw badRequest(`Hospital is open on ${dateIST.format('DD MMM YYYY')} during: ${formattedSlots}.`)
      }
    } catch (error: any) {
      loggerProvider.logger.error('checkHospitalStatus_Error', {
        error: error.message,
        stack: error.stack,
        dateUTC,
        orgId,
      })
      throw error
    }
  }

  async saveAppointmentsInDB(
    appointment: Omit<IAppointments, 'appointmentId'>,
    userProfile: UserProfile,
    userInfo: IAppointmentUserInfo,
  ): Promise<{ message: string }> {
    try {
      // 1. Critical DB writes (appointment + lead) inside a single tx — runs in parallel
      const { savedAppointment, appointmentToSave } = await this.saveAppointmentTx(appointment, userProfile)

      // 2. Background: activity log, notifications, reminder creation. Returns immediately.
      setImmediate(() => {
        this.runSaveAppointmentBackgroundWork(
          savedAppointment,
          appointmentToSave,
          appointment,
          userProfile,
          userInfo,
        ).catch(error => {
          loggerProvider.logger.error('saveAppointmentsInDB_BackgroundError', {
            error: error.message,
            stack: error.stack,
            appointmentId: savedAppointment._id?.toString(),
            orgId: userProfile.orgId,
          })
        })
      })

      loggerProvider.logger.info('saveAppointmentsInDB--> saveAppointmentsInDB->end')
      return { message: 'Appointment saved successfully' }
    } catch (error: any) {
      loggerProvider.logger.error('saveAppointmentsInDB_Error', {
        error: error.message,
        stack: error.stack,
        startDate: appointment.startDate,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  /**
   * Transactional core for saveAppointmentsInDB.
   * Atomically inserts the appointment and sets `currentAppointment` on the lead.
   * The two writes run in parallel inside the same Mongo session.
   */
  @Transactional
  private async saveAppointmentTx(
    appointment: Omit<IAppointments, 'appointmentId'>,
    _userProfile: UserProfile,
    options: { session?: any } = {},
  ): Promise<{ savedAppointment: any; appointmentToSave: any }> {
    const meetingLink = this.generateMeetingLinkIfNeeded(appointment.appointmentMode)
    const appointmentToSave = {
      ...appointment,
      ...(meetingLink ? { meetingLink } : {}),
    }

    // Save appointment first to get its _id
    const savedAppointment = await this.appointmentsRepository.saveAppointment(appointmentToSave as any, options)

    // Set currentAppointment on the lead (parallelized inside the same tx)
    const newLeadId = (savedAppointment as any).leadId || (appointment as any).leadId
    if (newLeadId) {
      await this.leadsRepository.updateLead(
        { _id: toObjectId(newLeadId.toString()) } as any,
        { currentAppointment: appointment.startDate } as any,
        options,
      )
    }

    return { savedAppointment, appointmentToSave }
  }

  /**
   * Background work for saveAppointmentsInDB:
   *   - writes the activity log
   *   - sends WhatsApp confirmation to doctor and patient
   *   - schedules auto-reminders
   *   - sends the appointment-reminder template to patient
   * Runs AFTER the HTTP response is sent. Failures are logged but never reach the client.
   */
  private async runSaveAppointmentBackgroundWork(
    savedAppointment: any,
    appointmentToSave: any,
    appointment: Omit<IAppointments, 'appointmentId'>,
    userProfile: UserProfile,
    userInfo: IAppointmentUserInfo,
  ): Promise<void> {
    const startDateIST = moment(appointment.startDate).tz('Asia/Kolkata').format('DD MMM YYYY [at] h:mm A')
    const startDateOnly = moment(appointment.startDate).tz('Asia/Kolkata').format('DD MMM YYYY')
    const startTimeOnly = moment(appointment.startDate).tz('Asia/Kolkata').format('h:mm A')
    const endDateIST = moment(appointment.endDate).tz('Asia/Kolkata').format('h:mm A')
    const description = `Appointment scheduled at ${startDateIST} to ${endDateIST} for user ${userInfo.username}`

    // Activity log (non-transactional)
    try {
      const activity: AddActivityDto = {
        activityType: ActivityType.APPOINTMENT_BOOKED,
        activityTime: TimezoneUtil.nowUTC(),
        source: appointment.source || 'system',
        appointmentId: savedAppointment._id as any,
        title: 'Appointment Scheduled',
        description,
        duration: envConfig.SLOT_DEFAULT_DURATION,
        result: 'Scheduled',
        nextAction: 'Follow up as needed',
        ...pick(savedAppointment, ['leadId', 'doctorId', 'patientId']),
      } as unknown as AddActivityDto
      await ActivityService.Instance.addActivity(activity, userProfile)
    } catch (error: any) {
      loggerProvider.logger.error('saveAppointment_ActivityError', {
        error: error.message,
        stack: error.stack,
        appointmentId: savedAppointment._id?.toString(),
      })
    }

    loggerProvider.logger.info('saveAppointmentsInDB--> bg->', userInfo, appointment?.source)

    const orgConfig = await OrganizationConfigurationService.Instance.getOrganizationConfiguration(userProfile.orgId)

    const drTemplate = orgConfig?.whatsappTemplate?.[WhatsAppTemplateType.DR_APPOINTMENT_CONFIRMATION_MESSAGE] ?? null
    this.sendAppointmentConfirmationToDoctor(
      appointment.doctorId,
      userProfile,
      userInfo,
      { ...appointmentToSave, appointmentId: savedAppointment._id.toString() },
      startDateOnly,
      startTimeOnly,
      drTemplate,
      orgConfig,
      'Confirm',
      'BOOKED',
    )

    // Auto-create reminders based on org config (fire-and-forget inside the BG block)
    const leadId = (savedAppointment as any).leadId?.toString() || (appointment as any).leadId
    if (leadId) {
      ReminderService.Instance.createAutoReminders(
        savedAppointment._id.toString(),
        leadId,
        appointment.startDate,
        appointment.endDate,
        userProfile.orgId,
        userProfile.userId,
      )
    }

    const appointmentTemplate =
      orgConfig.appointmentInformation?.[userInfo.language]?.[AppointmentTemplateType.BOOK_APPOINTMENT]

    loggerProvider.logger.info('saveAppointmentsInDB--> appointmentTemplate->', appointmentTemplate)
    if (!appointmentTemplate || appointmentTemplate.isEnabled === false) return
    // For WhatsApp-initiated bookings, the patient already knows — skip the patient template
    if (appointment?.source && appointment.source.toLocaleUpperCase() === SocialMediaType.WHATSAPP) return

    this.sendAppointmentConfirmationToPatient(
      userInfo,
      appointmentToSave,
      startDateOnly,
      startTimeOnly,
      appointmentTemplate,
      userProfile,
      orgConfig,
    )

    // Send appointment reminder with doctor, address and map details
    const reminderTemplate =
      orgConfig.appointmentInformation?.[userInfo.language]?.[AppointmentTemplateType.APPOINTMENT_REMINDER]
    if (reminderTemplate && reminderTemplate.isEnabled !== false) {
      this.sendAppointmentReminderToPatient(
        userInfo,
        { ...appointmentToSave, appointmentId: savedAppointment._id } as any,
        startTimeOnly,
        reminderTemplate,
        userProfile,
        orgConfig,
      )
    }
  }

  async cancelAppointment(
    query: any,
    comment: string,
    userProfile: UserProfile,
    source: string,
  ): Promise<{ message: string }> {
    try {
      // 1. Run only the critical DB writes (appointment + lead + reminders) atomically.
      //    Activity log and notifications are deferred to the background.
      const result = await this.cancelAppointmentTx(query, comment, userProfile)

      // 2. Idempotent path — nothing was actually cancelled now, no side effects to run
      if (!result.cancelled || !result.appointment) {
        return { message: result.message }
      }

      // 3. Schedule background work AFTER the response is sent. setImmediate guarantees
      //    we yield control back to the event loop so the HTTP response flushes first.
      const appointmentForBg = result.appointment
      setImmediate(() => {
        this.runCancelAppointmentBackgroundWork(appointmentForBg, userProfile, source).catch(error => {
          loggerProvider.logger.error('cancelAppointment_BackgroundError', {
            error: error.message,
            stack: error.stack,
            appointmentId: (appointmentForBg as any).appointmentId?.toString(),
            orgId: userProfile.orgId,
          })
        })
      })

      loggerProvider.logger.info('cancelAppointment--> end->')
      return { message: result.message }
    } catch (error: any) {
      loggerProvider.logger.error('cancelAppointment_Error', {
        error: error.message,
        stack: error.stack,
        query,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  /**
   * Transactional core for cancelAppointment.
   * Atomically updates the appointment, clears the lead's currentAppointment,
   * and cancels pending reminders. Kept minimal so the request returns fast.
   *
   * Activity log and notifications run in the background (see runCancelAppointmentBackgroundWork).
   *
   * Returns `cancelled: false` for idempotent no-ops (already cancelled / lost race).
   */
  @Transactional
  private async cancelAppointmentTx(
    query: any,
    comment: string,
    userProfile: UserProfile,
    options: { session?: any } = {},
  ): Promise<{ cancelled: boolean; message: string; appointment?: IAppointments }> {
    const appointment = await this.appointmentsRepository.getAppointment({
      ...query,
      orgId: toObjectId(userProfile.orgId),
    })
    if (!appointment) throw notFoundData('Appointment not found')

    // Idempotency: if already cancelled, no-op
    if ((appointment as any).status === AppointmentStatus.CANCELLED) {
      return { cancelled: false, message: 'Appointment already cancelled' }
    }
    if ((appointment as any).status !== AppointmentStatus.PENDING) {
      throw badRequest(`Cannot cancel appointment in ${(appointment as any).status} status`)
    }

    const appointmentId = (appointment as any).appointmentId

    // Conditional update: only PENDING -> CANCELLED. If a concurrent request already
    // cancelled it, modifiedCount will be 0 and we return idempotently.
    const updateResult = await this.appointmentsRepository.updateAppointment(
      { _id: appointmentId, status: AppointmentStatus.PENDING } as any,
      {
        status: AppointmentStatus.CANCELLED,
        comment,
        updatedAt: TimezoneUtil.nowUTC(),
        updatedBy: userProfile.userId,
      } as any,
      options,
    )
    if (updateResult.modifiedCount === 0) {
      return { cancelled: false, message: 'Appointment already cancelled' }
    }

    // Update lead and cancel reminders together (parallel writes inside the same tx)
    const cancelLeadId = (appointment as any).leadId
    await Promise.all([
      cancelLeadId
        ? this.leadsRepository.updateLead(
            { _id: toObjectId(cancelLeadId.toString()) } as any,
            { currentAppointment: null } as any,
            options,
          )
        : Promise.resolve(),
      ReminderService.Instance.cancelRemindersByAppointmentId(appointmentId?.toString(), userProfile.orgId, options),
    ])

    return {
      cancelled: true,
      message: 'Appointment cancelled successfully',
      appointment: appointment as unknown as IAppointments,
    }
  }

  /**
   * Background work for cancelAppointment:
   *   - writes the activity log
   *   - sends WhatsApp notifications to patient + doctor
   * Runs AFTER the HTTP response is sent. Failures are logged but never bubble to the client.
   */
  private async runCancelAppointmentBackgroundWork(
    appointment: IAppointments,
    userProfile: UserProfile,
    source: string,
  ): Promise<void> {
    // Write activity log (non-transactional — log entries don't need atomicity with the cancel)
    try {
      const activity: AddActivityDto = {
        activityType: ActivityType.APPOINTMENT_CANCELLED,
        activityTime: TimezoneUtil.nowUTC(),
        source: appointment.source || 'system',
        appointmentId: (appointment as any).appointmentId,
        title: 'Appointment Cancelled',
        description: 'Appointment has been cancelled',
        duration: envConfig.SLOT_DEFAULT_DURATION,
        result: 'Cancelled',
        nextAction: 'Follow up as needed',
        ...pick(appointment, ['leadId', 'doctorId', 'patientId']),
      } as unknown as AddActivityDto
      await ActivityService.Instance.addActivity(activity, userProfile)
    } catch (error: any) {
      loggerProvider.logger.error('cancelAppointment_ActivityError', {
        error: error.message,
        stack: error.stack,
        appointmentId: (appointment as any).appointmentId?.toString(),
      })
    }

    // Send WhatsApp templates to patient + doctor
    await this.sendCancelAppointmentNotifications(appointment, userProfile, source)
  }

  /**
   * Sends cancel-appointment WhatsApp notifications to the patient and doctor.
   * Runs OUTSIDE the DB transaction so external API calls don't hold transaction locks.
   */
  private async sendCancelAppointmentNotifications(
    appointment: IAppointments,
    userProfile: UserProfile,
    source: string,
  ): Promise<void> {
    const userInfo = await this.getUserNameAndMobileNumberOfUser(
      pick(appointment, ['leadId', 'patientId', 'referenceId']) as any,
      userProfile.orgId,
    )
    loggerProvider.logger.info('cancelAppointment--> userInfo->', userInfo)

    if (!userInfo || !userInfo.mobileNumber) return

    const orgConfig = await OrganizationConfigurationService.Instance.getOrganizationConfiguration(userProfile.orgId)
    const cancelTemplate =
      orgConfig.appointmentInformation?.[userInfo.language]?.[AppointmentTemplateType.CANCEL_APPOINTMENT]
    const startDateOnly = moment(appointment.startDate).tz('Asia/Kolkata').format('DD MMM YYYY')
    const startTimeOnly = moment(appointment.startDate).tz('Asia/Kolkata').format('h:mm A')

    const drTemplate = orgConfig?.whatsappTemplate?.[WhatsAppTemplateType.DR_APPOINTMENT_CONFIRMATION_MESSAGE] ?? null

    this.sendAppointmentConfirmationToDoctor(
      appointment.doctorId as any,
      userProfile,
      userInfo,
      appointment as any,
      startDateOnly,
      startTimeOnly,
      drTemplate,
      orgConfig,
      'Appointment Cancelled',
      'CANCELLED',
    )

    loggerProvider.logger.info('cancelAppointment--> cancelTemplate->', cancelTemplate)

    if (!cancelTemplate || cancelTemplate.isEnabled === false) return
    // For WhatsApp-initiated cancellations, the patient already knows — skip the patient template
    if (source && source.toLocaleUpperCase() === SocialMediaType.WHATSAPP) return

    this.sendAppointmentConfirmationToPatient(
      userInfo,
      appointment as any,
      startDateOnly,
      startTimeOnly,
      cancelTemplate,
      userProfile,
      orgConfig,
      'Appointment Cancelled',
    )
  }

  async updateAppointmentStatus(
    appointmentId: string,
    status: AppointmentStatus,
    comment: string | undefined,
    userProfile: UserProfile,
  ): Promise<{ message: string }> {
    try {
      const appointment = await this.appointmentsRepository.getAppointment({
        _id: toObjectId(appointmentId),
        orgId: toObjectId(userProfile.orgId),
      })
      if (!appointment) throw badRequest('Appointment not found')

      if ((appointment as any).status === status) {
        throw badRequest(`Appointment is already ${status}`)
      }

      if ((appointment as any).status === AppointmentStatus.CANCELLED) {
        throw badRequest('Cannot update status of a cancelled appointment')
      }

      const updateData: any = {
        status,
        updatedAt: TimezoneUtil.nowUTC(),
        updatedBy: userProfile.userId,
      }
      if (comment) {
        updateData.comment = comment
      }

      await this.appointmentsRepository.updateAppointment({ _id: toObjectId(appointmentId) } as any, updateData, {})

      const activity: AddActivityDto = {
        activityType: ActivityType.APPOINTMENT,
        activityTime: TimezoneUtil.nowUTC(),
        source: appointment.source || 'system',
        appointmentId: (appointment as any).appointmentId,
        title: `Appointment ${status}`,
        description: `Appointment status updated to ${status}`,
        duration: envConfig.SLOT_DEFAULT_DURATION,
        result: status,
        nextAction: 'Follow up as needed',
        ...pick(appointment, ['leadId', 'doctorId', 'patientId']),
      } as unknown as AddActivityDto

      await ActivityService.Instance.addActivity(activity, userProfile)

      // Send WhatsApp notification to patient and doctor
      const userInfo = await this.getUserNameAndMobileNumberOfUser(
        pick(appointment, ['leadId', 'patientId', 'referenceId']) as any,
        userProfile.orgId,
      )
      if (userInfo && userInfo.mobileNumber) {
        const orgConfig = await OrganizationConfigurationService.Instance.getOrganizationConfiguration(
          userProfile.orgId,
        )
        const startDateOnly = moment(appointment.startDate).tz('Asia/Kolkata').format('DD MMM YYYY')
        const startTimeOnly = moment(appointment.startDate).tz('Asia/Kolkata').format('h:mm A')

        const statusLabel =
          status === AppointmentStatus.COMPLETED
            ? 'Completed'
            : status === AppointmentStatus.IN_PROGRESS
              ? 'In Progress'
              : status === AppointmentStatus.NO_SHOW
                ? 'No Show'
                : status

        if (status === AppointmentStatus.NO_SHOW) {
          // Send missed appointment WhatsApp template
          const missedTemplate =
            orgConfig.appointmentInformation?.[userInfo.language]?.[AppointmentTemplateType.MISSED_APPOINTMENT]
          if (missedTemplate && missedTemplate.isEnabled !== false) {
            this.sendMissedAppointmentToPatient(
              userInfo,
              appointment as any,
              startDateOnly,
              startTimeOnly,
              missedTemplate,
              userProfile,
              orgConfig,
            )
          }
        } else if (status === AppointmentStatus.COMPLETED) {
          // Send post-appointment feedback WhatsApp template
          const feedbackTemplate = orgConfig?.whatsappTemplate?.[WhatsAppTemplateType.FEEDBACK_WHATSAPP]
          if (feedbackTemplate && feedbackTemplate.isEnabled !== false) {
            this.sendPostAppointmentFeedback(userInfo, feedbackTemplate, userProfile, orgConfig)
          }
        }

        if (status !== AppointmentStatus.NO_SHOW) {
          const templateType =
            status === AppointmentStatus.CANCELLED
              ? AppointmentTemplateType.CANCEL_APPOINTMENT
              : AppointmentTemplateType.BOOK_APPOINTMENT

          const appointmentTemplate = orgConfig.appointmentInformation?.[userInfo.language]?.[templateType]
          const drTemplate =
            orgConfig?.whatsappTemplate?.[WhatsAppTemplateType.DR_APPOINTMENT_CONFIRMATION_MESSAGE] ?? null

          this.sendAppointmentConfirmationToDoctor(
            appointment.doctorId as any,
            userProfile,
            userInfo,
            appointment as any,
            startDateOnly,
            startTimeOnly,
            drTemplate,
            orgConfig,
            statusLabel,
            status === AppointmentStatus.CANCELLED ? 'CANCELLED' : undefined,
          )

          if (appointmentTemplate && appointmentTemplate.isEnabled !== false) {
            this.sendAppointmentConfirmationToPatient(
              userInfo,
              appointment as any,
              startDateOnly,
              startTimeOnly,
              appointmentTemplate,
              userProfile,
              orgConfig,
              statusLabel,
            )
          }
        }
      }

      // Cancel pending reminders when appointment is completed, cancelled, or no-show
      if (
        status === AppointmentStatus.COMPLETED ||
        status === AppointmentStatus.CANCELLED ||
        status === AppointmentStatus.NO_SHOW
      ) {
        ReminderService.Instance.cancelRemindersByAppointmentId(appointmentId, userProfile.orgId)

        // Clear currentAppointment on the lead
        const statusLeadId = (appointment as any).leadId
        if (statusLeadId) {
          await this.leadsRepository.updateLead(
            { _id: toObjectId(statusLeadId.toString()) } as any,
            { currentAppointment: null } as any,
          )
        }
      }

      return { message: `Appointment status updated to ${status}` }
    } catch (error: any) {
      loggerProvider.logger.error('updateAppointmentStatus_Error', {
        error: error.message,
        stack: error.stack,
        appointmentId,
        status,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  async deleteAppointments(referenceId: string, userProfile: UserProfile): Promise<any> {
    try {
      // Fetch appointment before deleting to get leadId for activity
      const appointment = await this.appointmentsRepository.getAppointment({
        referenceId,
        orgId: toObjectId(userProfile.orgId),
      })

      await this.appointmentsRepository.removeAppointment({
        referenceId,
        orgId: toObjectId(userProfile.orgId),
      })

      // Log activity for appointment deletion
      if (appointment) {
        const activity: AddActivityDto = {
          activityType: ActivityType.APPOINTMENT_DELETED,
          activityTime: TimezoneUtil.nowUTC(),
          source: appointment.source || 'system',
          appointmentId: (appointment as any).appointmentId,
          title: 'Appointment Deleted',
          description: 'Appointment has been deleted',
          duration: envConfig.SLOT_DEFAULT_DURATION,
          result: 'Deleted',
          nextAction: 'Follow up as needed',
          ...pick(appointment, ['leadId', 'doctorId', 'patientId']),
        } as unknown as AddActivityDto
        await ActivityService.Instance.addActivity(activity, userProfile)
      }

      return { message: 'Appointment deleted successfully' }
    } catch (error: any) {
      loggerProvider.logger.error('deleteAppointments_Error', {
        error: error.message,
        stack: error.stack,
        referenceId,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  async updateAppointments(
    appointment: Partial<IAppointments>,
    userProfile: UserProfile,
    result: IAppointments,
    userInfo: IAppointmentUserInfo,
  ): Promise<{ message: string }> {
    try {
      // 1. Critical DB writes (appointment + lead) inside the transaction
      const { meetingLink } = await this.updateAppointmentTx(appointment, userProfile, result)

      // 2. Background work: reminders, activity log, notifications
      setImmediate(() => {
        this.runUpdateAppointmentBackgroundWork(appointment, result, userProfile, userInfo, meetingLink).catch(
          error => {
            loggerProvider.logger.error('updateAppointments_BackgroundError', {
              error: error.message,
              stack: error.stack,
              appointmentId: (result as any).appointmentId?.toString(),
              orgId: userProfile.orgId,
            })
          },
        )
      })

      return { message: 'Appointment Rescheduled successfully' }
    } catch (error: any) {
      loggerProvider.logger.error('updateAppointments_Error', {
        error: error.message,
        stack: error.stack,
        appointmentId: result.appointmentId,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  /**
   * Transactional core for updateAppointments (reschedule).
   * Atomically updates the appointment doc and the lead's `currentAppointment`.
   */
  @Transactional
  private async updateAppointmentTx(
    appointment: Partial<IAppointments>,
    userProfile: UserProfile,
    result: IAppointments,
    options: { session?: any } = {},
  ): Promise<{ meetingLink: string | undefined }> {
    // Handle meeting link generation for mode changes
    const existingMode = (result as any).appointmentMode
    const existingLink = (result as any).meetingLink
    const newMode = appointment.appointmentMode || existingMode
    const modeChanged = appointment.appointmentMode && appointment.appointmentMode !== existingMode

    let meetingLink: string | undefined
    if (newMode === AppointmentMode.VIDEO_CALL || newMode === AppointmentMode.VOICE_CALL) {
      meetingLink = existingLink || generateJitsiMeetingLink()
    }

    const updateData: any = {
      ...pick(appointment, ['startDate', 'endDate', 'duration', 'description', 'doctorId']),
      updatedAt: TimezoneUtil.nowUTC(),
      updatedBy: userProfile.userId,
    }
    if (appointment.appointmentMode) {
      updateData.appointmentMode = appointment.appointmentMode
    }
    if (meetingLink) {
      updateData.meetingLink = meetingLink
    } else if (modeChanged && newMode === AppointmentMode.WALK_IN) {
      updateData.meetingLink = null
    }

    const rescheduleLeadId = (result as any).leadId || (appointment as any).leadId

    // Run appointment update + lead update in parallel inside the same tx
    await Promise.all([
      this.appointmentsRepository.updateAppointment({ _id: result.appointmentId } as any, updateData, options),
      rescheduleLeadId
        ? this.leadsRepository.updateLead(
            { _id: toObjectId(rescheduleLeadId.toString()) } as any,
            { currentAppointment: appointment.startDate || result.startDate } as any,
            options,
          )
        : Promise.resolve(),
    ])

    return { meetingLink }
  }

  /**
   * Background work for updateAppointments (reschedule):
   *   - cancels old reminders + creates new ones
   *   - writes the activity log
   *   - sends WhatsApp confirmation to doctor + patient (if time changed)
   * Runs AFTER the HTTP response is sent.
   */
  private async runUpdateAppointmentBackgroundWork(
    appointment: Partial<IAppointments>,
    result: IAppointments,
    userProfile: UserProfile,
    userInfo: IAppointmentUserInfo,
    meetingLink: string | undefined,
  ): Promise<void> {
    const appointmentIdStr = (result.appointmentId as any)?.toString()
    const leadIdStr = (result as any).leadId?.toString() || (appointment as any).leadId

    // Cancel old reminders and create new ones (fire-and-forget)
    if (appointmentIdStr) {
      ReminderService.Instance.cancelRemindersByAppointmentId(appointmentIdStr, userProfile.orgId)
      if (leadIdStr && appointment.startDate && appointment.endDate) {
        ReminderService.Instance.createAutoReminders(
          appointmentIdStr,
          leadIdStr,
          appointment.startDate,
          appointment.endDate,
          userProfile.orgId,
          userProfile.userId,
        )
      }
    }

    const startDateOnly = moment(appointment.startDate).tz('Asia/Kolkata').format('DD MMM YYYY')
    const startTimeOnly = moment(appointment.startDate).tz('Asia/Kolkata').format('h:mm A')
    const startDateIST = moment(appointment.startDate).tz('Asia/Kolkata').format('DD MMM YYYY [at] h:mm A')
    const endDateIST = moment(appointment.endDate).tz('Asia/Kolkata').format('h:mm A')
    const description = `Appointment Rescheduled at ${startDateIST} to ${endDateIST}`

    // Activity log
    try {
      const activity: AddActivityDto = {
        activityType: ActivityType.APPOINTMENT,
        activityTime: TimezoneUtil.nowUTC(),
        source: appointment.source || 'system',
        appointmentId: result.appointmentId,
        title: 'Appointment Rescheduled',
        description,
        duration: envConfig.SLOT_DEFAULT_DURATION,
        result: 'Rescheduled',
        nextAction: 'Follow up as needed',
        ...pick(appointment, ['leadId', 'doctorId', 'patientId']),
      }
      await ActivityService.Instance.addActivity(activity, userProfile)
    } catch (error: any) {
      loggerProvider.logger.error('updateAppointments_ActivityError', {
        error: error.message,
        stack: error.stack,
        appointmentId: appointmentIdStr,
      })
    }

    loggerProvider.logger.info('updateAppointments--> bg->', userInfo, appointment.source)

    // Send WhatsApp confirmation only if time actually changed
    const timeChanged =
      new Date(appointment.startDate as Date).getTime() !== new Date(result.startDate).getTime() ||
      new Date(appointment.endDate as Date).getTime() !== new Date(result.endDate).getTime()

    if (!timeChanged) return

    const orgConfig = await OrganizationConfigurationService.Instance.getOrganizationConfiguration(userProfile.orgId)

    const drTemplate = orgConfig?.whatsappTemplate?.[WhatsAppTemplateType.DR_APPOINTMENT_CONFIRMATION_MESSAGE] ?? null

    const updatedAppointmentData: IAppointments = {
      ...result,
      ...pick(appointment, ['startDate', 'endDate', 'duration', 'description', 'doctorId']),
      ...(meetingLink ? { meetingLink } : {}),
    }

    this.sendAppointmentConfirmationToDoctor(
      appointment.doctorId,
      userProfile,
      userInfo,
      updatedAppointmentData,
      startDateOnly,
      startTimeOnly,
      drTemplate,
      orgConfig,
      'Confirm',
      'RESCHEDULED',
    )

    const appointmentTemplate =
      orgConfig.appointmentInformation?.[userInfo.language]?.[AppointmentTemplateType.BOOK_APPOINTMENT]

    loggerProvider.logger.info('updateAppointments--> appointmentTemplate->', appointmentTemplate)

    if (!appointmentTemplate || appointmentTemplate.isEnabled === false) return
    // For WhatsApp-initiated reschedules, the patient already knows — skip the patient template
    if (appointment?.source && appointment.source.toLocaleUpperCase() === SocialMediaType.WHATSAPP) return

    this.sendAppointmentConfirmationToPatient(
      userInfo,
      updatedAppointmentData,
      startDateOnly,
      startTimeOnly,
      appointmentTemplate,
      userProfile,
      orgConfig,
    )
  }

  async getAllAppointments(query: any): Promise<IAppointments[]> {
    try {
      // Defensive tenant guard — the orgless overload is only used
      // internally; throw loudly if a future caller forgets to scope.
      if (!query?.orgId) {
        loggerProvider.logger.error('getAllAppointments_MissingOrgId', { query })
        throw new Error('orgId is required to list appointments')
      }
      return await this.appointmentsRepository.getAllAppointments(query)
    } catch (error: any) {
      loggerProvider.logger.error('getAllAppointments_Error', { error: error.message, stack: error.stack, query })
      throw error
    }
  }

  // Calendar-dots endpoint. Returns the distinct local-day (Asia/Kolkata)
  // date strings inside [startDate, endDate] that have at least one matching
  // appointment. Drives the FE month-calendar dot rendering without paying
  // the full-document fetch cost.
  async getCalendarDates(
    query: { startDate: string; endDate: string; doctorId?: string; status?: string; search?: string },
    userProfile: UserProfile,
  ): Promise<{ dates: string[] }> {
    try {
      const match: any = {
        orgId: toObjectId(userProfile.orgId),
        startDate: {
          $gte: new Date(query.startDate),
          $lte: new Date(query.endDate),
        },
      }
      if (query.status) match.status = query.status
      if (query.doctorId) match.doctorId = toObjectId(query.doctorId)

      const dates = await this.appointmentsRepository.getCalendarDates(match, {
        search: query.search?.trim() || undefined,
      })
      return { dates }
    } catch (error: any) {
      loggerProvider.logger.error('getAppointmentCalendarDates_Error', {
        error: error.message,
        stack: error.stack,
        orgId: userProfile.orgId,
        query,
      })
      throw error
    }
  }

  async getAppointments(
    query: GetAppointmentQueryDto,
    userProfile: UserProfile,
  ): Promise<IAppointments[] | { data: any[]; total: number; skip: number; limit: number; counts?: { all: number; scheduled: number; cancelled: number } }> {
    try {
      // ── Legacy needAllTimeList path ────────────────────────────
      // Lead detail, patient detail, calendar view, AICopilot, and the
      // available-slots fetch all pass needAllTimeList=true and expect a
      // bare array with no future-date guard and no status filter applied.
      // Preserve that response shape exactly.
      if (query.needAllTimeList) {
        const appointments = await this.appointmentsRepository.getAllAppointments({
          orgId: toObjectId(userProfile.orgId),
          ...omit(query, [
            'needAllTimeList', 'appointmentDate', 'status',
            'startDate', 'endDate', 'search', 'searchBy',
            'includeCounts', 'skip', 'limit', 'sortBy', 'orderBy',
            'priority', 'category', 'moduleKey', 'sectionKey', 'refId', 'assignToUserId',
          ]),
        })
        return appointments
      }

      // ── Paginated $facet path (Scheduling tab + new envelope shape) ──
      const numericLimit = Math.min(Math.max(Number(query.limit) || 25, 1), 100)
      const numericSkip = Math.max(Number(query.skip) || 0, 0)
      const orderBy = (query.orderBy || 'DESC').toUpperCase()
      const sortDir: 1 | -1 = orderBy === 'ASC' ? 1 : -1
      // Friendly aliases — schema field is `startDate`.
      const sortKey = (query.sortBy === 'appointmentDate' || query.sortBy === 'appointmentTime' || !query.sortBy)
        ? 'startDate'
        : query.sortBy

      // baseMatch: cross-facet filters that narrow every count.
      const baseMatch: Record<string, any> = {
        orgId: toObjectId(userProfile.orgId),
      }
      if (query.doctorId) baseMatch.doctorId = toObjectId(query.doctorId)
      if (query.patientId) baseMatch.patientId = toObjectId(query.patientId)
      if (query.leadId) baseMatch.leadId = toObjectId(query.leadId)
      if (query.referenceId) baseMatch.referenceId = query.referenceId

      // dateMatch: appointment window on schema `startDate`.
      //  - startDate/endDate range wins when supplied
      //  - appointmentDate single-day is the alias
      //  - otherwise default to `endDate >= now` (future-only) to preserve
      //    the legacy implicit "upcoming appointments" view for callers that
      //    pass no date filter at all (matches previous behavior).
      const dateMatch: Record<string, any> = {}
      if (query.startDate || query.endDate) {
        const range: any = {}
        if (query.startDate) range.$gte = new Date(query.startDate)
        if (query.endDate) range.$lte = new Date(query.endDate)
        dateMatch.startDate = range
      } else if (query.appointmentDate) {
        const day = moment.tz(query.appointmentDate, 'Asia/Kolkata')
        dateMatch.startDate = {
          $gte: day.clone().startOf('day').toDate(),
          $lte: day.clone().endOf('day').toDate(),
        }
      } else {
        dateMatch.endDate = gteOperator(moment.utc().toDate())
      }

      const statusMatch: Record<string, any> = query.status ? { status: query.status } : {}

      const result = await this.appointmentsRepository.getPaginatedAppointments({
        baseMatch,
        dateMatch,
        statusMatch,
        search: query.search,
        searchBy: query.searchBy,
        sort: { [sortKey]: sortDir },
        skip: numericSkip,
        limit: numericLimit,
        includeCounts: query.includeCounts === true || String(query.includeCounts) === 'true',
        // DB enum → FE stat-card mapping. PENDING is the active "Scheduled"
        // state; IN_PROGRESS is included so an in-flight appointment still
        // counts as scheduled rather than disappearing from the card.
        scheduledStatuses: [AppointmentStatus.PENDING, AppointmentStatus.IN_PROGRESS],
        cancelledStatuses: [AppointmentStatus.CANCELLED],
      })

      return { ...result, skip: numericSkip, limit: numericLimit }
    } catch (error: any) {
      loggerProvider.logger.error('getAppointments_Error', {
        error: error.message,
        stack: error.stack,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  async checkAvailability(
    appointmentDate: string,
    userProfile: UserProfile,
  ): Promise<{ message: string; availableSlots: any[] }> {
    try {
      const availableSlots = await this.getAvailableSlotsByDate(
        { appointmentDate, status: AppointmentStatus.PENDING },
        userProfile,
      )

      if (availableSlots.length <= 0) {
        return { message: 'No Available slots for today. Can you give us time for tomorrow', availableSlots: [] }
      }

      return { message: 'Slots are available for booking', availableSlots }
    } catch (error: any) {
      loggerProvider.logger.error('checkAvailability_Error', {
        error: error.message,
        stack: error.stack,
        appointmentDate,
        orgId: userProfile.orgId,
      })
      return { message: 'No Available slots for today. Can you give us time for tomorrow', availableSlots: [] }
    }
  }

  async getAvailableSlotsByDate(
    query: Omit<GetAppointmentQueryDto, 'leadId' | 'needAllTimeList'>,
    userProfile: UserProfile,
  ): Promise<{ start: string; end: string }[]> {
    try {
      const appointmentDate = query.appointmentDate ?? TimezoneUtil.nowUTC().toISOString()
      const nowUTC = moment.utc()

      // Start & end of day (UTC equivalents of IST)
      const startOfDayUTC = moment.tz(appointmentDate, 'Asia/Kolkata').startOf('day').utc().toDate()
      const endOfDayUTC = moment.tz(appointmentDate, 'Asia/Kolkata').endOf('day').utc().toDate()

      // Fetch booked appointments (UTC)
      const bookedAppointments = await this.appointmentsRepository.getBookSlot(
        {
          orgId: toObjectId(userProfile.orgId),
          ...omit(query, ['appointmentDate', 'needAllTimeList']),
          status: AppointmentStatus.PENDING,
        },
        { startOfDay: startOfDayUTC, endOfDay: endOfDayUTC },
      )

      const dayOfWeek = moment.tz(appointmentDate, 'Asia/Kolkata').day()
      const config = await this.organizationConfigurationService.getOrganizationConfiguration(userProfile.orgId)
      const daySchedules = get(config.workingHours, `days.${dayOfWeek}`, [])

      // Hospital closed if no schedule
      if (!Array.isArray(daySchedules) || daySchedules.length === 0) {
        return []
      }

      const availableSlots: { start: string; end: string }[] = []

      // Loop through all open intervals of the day
      for (const schedule of daySchedules) {
        const startHours = Math.floor(schedule.startTime)
        const startMinutes = Math.round((schedule.startTime - startHours) * 60)
        const endHours = Math.floor(schedule.endTime)
        const endMinutes = Math.round((schedule.endTime - endHours) * 60)

        const slotStartIST = moment.tz(appointmentDate, 'Asia/Kolkata').hour(startHours).minute(startMinutes).second(0)
        const slotEndIST = moment.tz(appointmentDate, 'Asia/Kolkata').hour(endHours).minute(endMinutes).second(0)

        let currentStartUTC = slotStartIST.clone().utc()
        const workEndUTC = slotEndIST.clone().utc()

        // Generate slots inside this interval
        while (currentStartUTC.isBefore(workEndUTC)) {
          const currentEndUTC = currentStartUTC.clone().add(envConfig.SLOT_DEFAULT_DURATION, 'minutes')

          // Skip past slots
          if (currentEndUTC.isSameOrBefore(nowUTC)) {
            currentStartUTC = currentEndUTC
            continue
          }

          // Check overlap with booked appointments
          const isOverlapping = bookedAppointments.some(a => {
            const bookedStartUTC = moment.utc(a.startDate)
            const bookedEndUTC = moment.utc(a.endDate)
            return currentStartUTC.isBefore(bookedEndUTC) && currentEndUTC.isAfter(bookedStartUTC)
          })

          // Add if available
          if (!isOverlapping && currentEndUTC.isSameOrBefore(workEndUTC)) {
            availableSlots.push({
              start: currentStartUTC.clone().tz('Asia/Kolkata').format('YYYY-MM-DD HH:mm:ss'),
              end: currentEndUTC.clone().tz('Asia/Kolkata').format('YYYY-MM-DD HH:mm:ss'),
            })
          }

          currentStartUTC = currentEndUTC
        }
      }

      return availableSlots
    } catch (error: any) {
      loggerProvider.logger.error('getAvailableSlotsByDate_Error', {
        error: error.message,
        stack: error.stack,
        appointmentDate: query.appointmentDate,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  async getAppointmentByMonth(
    query: Omit<GetAppointmentQueryDto, 'leadId' | 'needAllTimeList'>,
    userProfile: UserProfile,
  ): Promise<Record<string, any[]>> {
    try {
      // Normalize appointmentDate to a Date object
      let appointmentDate: Date
      if (!query.appointmentDate) {
        appointmentDate = TimezoneUtil.nowUTC()
      } else if (typeof query.appointmentDate === 'string') {
        // Use moment to parse string, respecting timezone if present
        appointmentDate = moment.parseZone(query.appointmentDate).toDate()
      } else if ((query.appointmentDate as any) instanceof Date) {
        appointmentDate = query.appointmentDate
      } else {
        throw badRequest('Invalid appointmentDate format')
      }

      // Calculate start and end of month in UTC
      const startOfMonth = new Date(
        Date.UTC(appointmentDate.getUTCFullYear(), appointmentDate.getUTCMonth(), 1, 0, 0, 0, 0),
      )
      const endOfMonth = new Date(
        Date.UTC(appointmentDate.getUTCFullYear(), appointmentDate.getUTCMonth() + 1, 0, 23, 59, 59, 999),
      )

      // Fetch booked appointments from DB (all in UTC)
      const bookedAppointments = await this.appointmentsRepository.getBookSlot(
        {
          orgId: toObjectId(userProfile.orgId),
          status: AppointmentStatus.PENDING,
          ...omit(query, ['appointmentDate', 'needAllTimeList']),
        },
        { startOfDay: startOfMonth, endOfDay: endOfMonth },
      )

      // Group appointments by date in IST
      const groupedByDate: Record<string, any[]> = {}
      for (const appt of bookedAppointments) {
        const dateKey = moment(appt.startDate).tz('Asia/Kolkata').format('YYYY-MM-DD')
        if (!groupedByDate[dateKey]) groupedByDate[dateKey] = []
        groupedByDate[dateKey].push(appt)
      }

      return groupedByDate
    } catch (error: any) {
      loggerProvider.logger.error('getAppointmentByMonth_Error', {
        error: error.message,
        stack: error.stack,
        appointmentDate: query.appointmentDate,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  async sendAddressToUser(referenceId: string, userProfile: UserProfile): Promise<{ message: string }> {
    try {
      const userInfo = await this.getUserNameAndMobileNumberOfUser({ referenceId }, userProfile.orgId)
      if (!userInfo || !userInfo.mobileNumber) {
        throw badRequest('User not found or mobile number not available')
      }
      const orgConfig = await OrganizationConfigurationService.Instance.getOrganizationConfiguration(userProfile.orgId)
      if (!orgConfig.organizationAddress) {
        throw badRequest('Organization address not configured')
      }
      const addressTemplate =
        orgConfig.appointmentInformation?.[userInfo.language]?.[AppointmentTemplateType.SEND_ADDRESS]
      if (!addressTemplate || addressTemplate.isEnabled === false) {
        return { message: 'Address template not configured or disabled, skipping' }
      }
      await SocialService.Instance.sendSocialMessage(
        {
          message: addressTemplate.messageBody ?? '',
          socialId: userInfo.mobileNumber,
          source: SocialMediaType.WHATSAPP,
          orgId: userProfile.orgId,
          userId: userProfile.userId,
          buttons: addressTemplate.buttons,
          bodyObject: [],
          templateVariables: {
            leadName: userInfo.username ?? '',
            organizationAddress: orgConfig.organizationAddress?.address ?? '',
          },
          isTemplated: true,
          template: addressTemplate,
          needToAskForLead: false,
        },
        orgConfig.metaAttributes,
        orgConfig.phoneNumbersId,
      )

      // Follow up with any audio doc attached to the template so audio-first users
      // get a voice note alongside the text. WhatsApp Cloud disallows audio in
      // template headers (renderHeaderParam downgrades it to document), so we send
      // it as a standalone audio message after the template lands.
      const audioLinks = [
        ...(addressTemplate.documents?.headers ?? []),
        ...(addressTemplate.documents?.body ?? []),
      ]
        .filter(doc => doc?.type === 'audio' && doc.link)
        .map(doc => doc.link)
      for (const link of audioLinks) {
        await SocialService.Instance.sendSocialMessage(
          {
            message: '',
            socialId: userInfo.mobileNumber,
            source: SocialMediaType.WHATSAPP,
            orgId: userProfile.orgId,
            userId: userProfile.userId,
            mediaObject: {
              bucketKey: null,
              publicUrl: link,
              type: MediaTypeEnum.audio,
            },
            isTemplated: false,
            template: null,
            needToAskForLead: false,
          },
          orgConfig.metaAttributes,
          orgConfig.phoneNumbersId,
        )
      }

      return { message: 'Address sent successfully' }
    } catch (error: any) {
      loggerProvider.logger.error('sendAddressToUser_Error', {
        error: error.message,
        stack: error.stack,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  private async sendAppointmentConfirmationToPatient(
    userInfo: IAppointmentUserInfo,
    appointment: Omit<IAppointments, 'appointmentId'>,
    startDateOnly: string,
    startTimeOnly: string,
    appointmentTemplate: IWhatsAppTemplate,
    userProfile: UserProfile,
    orgConfig: IOrganizationConfiguration,
    status = 'Confirm',
  ): Promise<void> {
    try {
      const appointmentType = appointment.appointmentType || 'Consultation'
      const bodyObject = [status, userInfo.username, appointmentType, startDateOnly, startTimeOnly]
      const doctor = appointment.doctorId
        ? await this.doctorsRepository.getDoctor({
            _id: toObjectId(appointment.doctorId),
            orgId: toObjectId(userProfile.orgId),
          })
        : null
      const templateVariables = buildTemplateVariables({
        userInfo,
        appointment: { ...appointment, appointmentType },
        doctor: doctor ? { name: doctor.name } : undefined,
        orgAddress: orgConfig.organizationAddress?.address,
        status,
        formattedAppointmentDate: startDateOnly,
        formattedAppointmentTime: startTimeOnly,
      })
      const renderedMessage = appointmentTemplate.messageBody
        ? replaceTemplateVariables(appointmentTemplate.messageBody, bodyObject)
        : Messages.SPECIAL.SEND_APPOINTMENT_CONFIRMATION
      await SocialService.Instance.sendSocialMessage(
        {
          message: renderedMessage,
          socialId: userInfo.mobileNumber,
          source: SocialMediaType.WHATSAPP,
          orgId: userProfile.orgId,
          userId: userProfile.userId,
          buttons: appointmentTemplate.buttons,
          bodyObject,
          templateVariables,
          isTemplated: true,
          template: appointmentTemplate,
          needToAskForLead: false,
        },
        orgConfig.metaAttributes,
        orgConfig.phoneNumbersId,
      )
    } catch (error: any) {
      loggerProvider.logger.error('sendAppointmentConfirmationToPatient_Error', {
        error: error.message,
        stack: error.stack,
        mobileNumber: userInfo.mobileNumber,
      })
    }
  }

  private async sendMissedAppointmentToPatient(
    userInfo: IAppointmentUserInfo,
    appointment: Omit<IAppointments, 'appointmentId'>,
    startDateOnly: string,
    startTimeOnly: string,
    missedTemplate: IWhatsAppTemplate,
    userProfile: UserProfile,
    orgConfig: IOrganizationConfiguration,
  ): Promise<void> {
    try {
      const appointmentType = appointment.appointmentType || 'Consultation'
      const bodyObject = [userInfo.username, appointmentType, startDateOnly, startTimeOnly]
      const doctor = appointment.doctorId
        ? await this.doctorsRepository.getDoctor({
            _id: toObjectId(appointment.doctorId),
            orgId: toObjectId(userProfile.orgId),
          })
        : null
      const templateVariables = buildTemplateVariables({
        userInfo,
        appointment: { ...appointment, appointmentType },
        doctor: doctor ? { name: doctor.name } : undefined,
        orgAddress: orgConfig.organizationAddress?.address,
        formattedAppointmentDate: startDateOnly,
        formattedAppointmentTime: startTimeOnly,
      })
      const renderedMessage = missedTemplate.messageBody
        ? replaceTemplateVariables(missedTemplate.messageBody, bodyObject)
        : `Dear ${userInfo.username}, you missed your appointment on ${startDateOnly} at ${startTimeOnly}. Please reschedule.`
      await SocialService.Instance.sendSocialMessage(
        {
          message: renderedMessage,
          socialId: userInfo.mobileNumber,
          source: SocialMediaType.WHATSAPP,
          orgId: userProfile.orgId,
          userId: userProfile.userId,
          buttons: missedTemplate.buttons,
          bodyObject,
          templateVariables,
          isTemplated: true,
          template: missedTemplate,
          needToAskForLead: false,
          trackingId: `missed_appointment_${Date.now()}`,
        },
        orgConfig.metaAttributes,
        orgConfig.phoneNumbersId,
      )
    } catch (error: any) {
      loggerProvider.logger.error('sendMissedAppointmentToPatient_Error', {
        error: error.message,
        stack: error.stack,
        mobileNumber: userInfo.mobileNumber,
      })
    }
  }

  private async sendPostAppointmentFeedback(
    userInfo: IAppointmentUserInfo,
    feedbackTemplate: IWhatsAppTemplate,
    userProfile: UserProfile,
    orgConfig: IOrganizationConfiguration,
  ): Promise<void> {
    try {
      const bodyObject = [userInfo.username]
      const templateVariables = buildTemplateVariables({
        userInfo,
        orgAddress: orgConfig.organizationAddress?.address,
      })
      const renderedMessage = feedbackTemplate.messageBody
        ? replaceTemplateVariables(feedbackTemplate.messageBody, bodyObject)
        : `Dear ${userInfo.username}, thank you for visiting. Please share your feedback.`
      await SocialService.Instance.sendSocialMessage(
        {
          message: renderedMessage,
          socialId: userInfo.mobileNumber,
          source: SocialMediaType.WHATSAPP,
          orgId: userProfile.orgId,
          userId: userProfile.userId,
          buttons: feedbackTemplate.buttons,
          bodyObject,
          templateVariables,
          isTemplated: true,
          template: feedbackTemplate,
          needToAskForLead: false,
          trackingId: `post_appointment_feedback_${Date.now()}`,
        },
        orgConfig.metaAttributes,
        orgConfig.phoneNumbersId,
      )
    } catch (error: any) {
      loggerProvider.logger.error('sendPostAppointmentFeedback_Error', {
        error: error.message,
        stack: error.stack,
        mobileNumber: userInfo.mobileNumber,
      })
    }
  }

  private async sendAppointmentConfirmationToDoctor(
    doctorId: string | undefined,
    userProfile: UserProfile,
    userInfo: IAppointmentUserInfo,
    appointment: Partial<IAppointments>,
    startDateOnly: string,
    startTimeOnly: string,
    appointmentTemplate: IWhatsAppTemplate | null,
    orgConfig: IOrganizationConfiguration,
    status = 'Confirm',
    emailEventType?: 'BOOKED' | 'RESCHEDULED' | 'CANCELLED',
  ): Promise<void> {
    if (!doctorId) return
    try {
      const doctor = await this.doctorsRepository.getDoctor({
        _id: toObjectId(doctorId),
        orgId: toObjectId(userProfile.orgId),
      })
      if (doctor && doctor.mobileNumber) {
        loggerProvider.logger.info('sendAppointmentConfirmationToDoctor--> sending confirmation to doctor', {
          doctorId,
        })
        if (appointmentTemplate && appointmentTemplate.isEnabled !== false) {
          const appointmentType = appointment.appointmentType || 'General'
          const leadId = userInfo.leadId?.toString() ?? '2'
          const bodyObject = [
            doctor.name,
            status,
            userInfo.username,
            userInfo.mobileNumber,
            appointmentType,
            startDateOnly,
            startTimeOnly,
          ]
          const templateVariables = buildTemplateVariables({
            userInfo,
            appointment: { ...appointment, appointmentType, leadId },
            doctor: { name: doctor.name },
            orgAddress: orgConfig.organizationAddress?.address,
            status,
            formattedAppointmentDate: startDateOnly,
            formattedAppointmentTime: startTimeOnly,
          })
          const renderedMessage = appointmentTemplate.messageBody
            ? replaceTemplateVariables(appointmentTemplate.messageBody, bodyObject)
            : Messages.SPECIAL.SEND_APPOINTMENT_CONFIRMATION

          const buttons: string[] = [leadId]
          const request = {
            message: renderedMessage,
            socialId: doctor.mobileNumber,
            source: SocialMediaType.WHATSAPP,
            orgId: userProfile.orgId,
            userId: userProfile.userId,
            buttons,
            bodyObject,
            templateVariables,
            isTemplated: true,
            template: appointmentTemplate,
            needToAskForLead: false,
          }
          await SocialService.Instance.sendSocialMessage(request, orgConfig.metaAttributes, orgConfig.phoneNumbersId)
        }
      }
      // Send email with calendar invite to doctor
      if (emailEventType && doctor) {
        this.sendDoctorAppointmentEmail(
          doctor,
          userProfile,
          userInfo,
          appointment,
          startDateOnly,
          startTimeOnly,
          emailEventType,
        )
      }
    } catch (error: any) {
      loggerProvider.logger.error('sendAppointmentConfirmationToDoctor_Error', {
        error: error.message,
        stack: error.stack,
        doctorId,
      })
    }
  }

  private async sendDoctorAppointmentEmail(
    doctor: { name: string; email?: string },
    userProfile: UserProfile,
    userInfo: IAppointmentUserInfo,
    appointment: Partial<IAppointments>,
    startDateOnly: string,
    startTimeOnly: string,
    eventType: 'BOOKED' | 'RESCHEDULED' | 'CANCELLED',
  ): Promise<void> {
    try {
      if (!doctor.email) {
        loggerProvider.logger.info('sendDoctorAppointmentEmail: doctor has no email', { doctorName: doctor.name })
        return
      }

      const endTimeOnly = moment(appointment.endDate).tz('Asia/Kolkata').format('h:mm A')
      const emailData: DoctorAppointmentEmailRequest = {
        doctorName: doctor.name,
        doctorEmail: doctor.email,
        patientName: userInfo.username,
        appointmentType: appointment.appointmentType || 'General',
        date: startDateOnly,
        time: startTimeOnly,
        endTime: endTimeOnly,
        duration: appointment.duration || envConfig.SLOT_DEFAULT_DURATION,
        description: appointment.description,
        meetingLink: (appointment as any).meetingLink,
        appointmentMode: (appointment as any).appointmentMode,
        startDateUTC: new Date(appointment.startDate as Date),
        endDateUTC: new Date(appointment.endDate as Date),
        appointmentId: appointment.appointmentId || '0',
        orgId: userProfile.orgId,
        leadId: appointment.leadId,
        patientId: appointment.patientId,
      }

      let templateName: TemplateName
      let icsMethod: 'REQUEST' | 'CANCEL'

      switch (eventType) {
        case 'BOOKED':
          templateName = TemplateName.APPOINTMENT_BOOKED
          icsMethod = 'REQUEST'
          break
        case 'RESCHEDULED':
          templateName = TemplateName.APPOINTMENT_RESCHEDULED
          icsMethod = 'REQUEST'
          break
        case 'CANCELLED':
          templateName = TemplateName.APPOINTMENT_CANCELLED
          icsMethod = 'CANCEL'
          break
      }

      const templateResult = EmailTemplateService.Instance.getTemplateRequest(templateName)(emailData)
      const icsAttachment = CalendarUtil.createICSAttachment(emailData, icsMethod)

      NotificationService.Instance.sendEmailWithAttachment({
        email: doctor.email,
        html: templateResult.html,
        subject: templateResult.subject,
        attachments: [icsAttachment],
      })
    } catch (error: any) {
      loggerProvider.logger.error('sendDoctorAppointmentEmail_Error', {
        error: error.message,
        stack: error.stack,
        doctorName: doctor.name,
        eventType,
      })
    }
  }

  private async sendAppointmentReminderToPatient(
    userInfo: IAppointmentUserInfo,
    appointment: Partial<IAppointments>,
    startTimeOnly: string,
    reminderTemplate: IWhatsAppTemplate,
    userProfile: UserProfile,
    orgConfig: IOrganizationConfiguration,
  ): Promise<void> {
    try {
      // Fetch doctor name if doctorId is present
      let doctorName = ''
      if (appointment.doctorId) {
        const doctor = await this.doctorsRepository.getDoctor({
          _id: toObjectId(appointment.doctorId),
          orgId: toObjectId(userProfile.orgId),
        })
        if (doctor) {
          doctorName = doctor.name
        }
      }

      // Get org address and map link

      // Format date with day name (e.g., "Wednesday, 18 February 2026")
      const formattedDate = moment(appointment.startDate).tz('Asia/Kolkata').format('dddd, DD MMMM YYYY')

      // Body params: {{1}}=name, {{2}}=doctor, {{3}}=type, {{4}}=date, {{5}}=time, {{6}}=place, {{7}}=directions
      const appointmentType = appointment.appointmentType || 'Consultation'
      const bodyObject = [userInfo.username, doctorName, appointmentType, formattedDate, startTimeOnly]
      const templateVariables = buildTemplateVariables({
        userInfo,
        appointment: { ...appointment, appointmentType },
        doctor: { name: doctorName },
        orgAddress: orgConfig.organizationAddress?.address,
        formattedAppointmentDate: formattedDate,
        formattedAppointmentTime: startTimeOnly,
      })

      const renderedMessage = reminderTemplate.messageBody
        ? replaceTemplateVariables(reminderTemplate.messageBody, bodyObject)
        : ''

      await SocialService.Instance.sendSocialMessage(
        {
          message: renderedMessage,
          socialId: userInfo.mobileNumber,
          source: SocialMediaType.WHATSAPP,
          orgId: userProfile.orgId,
          userId: userProfile.userId,
          buttons: reminderTemplate.buttons,
          bodyObject,
          templateVariables,
          isTemplated: true,
          template: reminderTemplate,
          needToAskForLead: false,
          trackingId: `appointment_reminder_${Date.now()}`,
        },
        orgConfig.metaAttributes,
        orgConfig.phoneNumbersId,
      )

      // Note: reminderCount/$inc removed — caller updates remindersSent per tier
    } catch (error: any) {
      loggerProvider.logger.error('sendAppointmentReminderToPatient_Error', {
        error: error.message,
        stack: error.stack,
        mobileNumber: userInfo.mobileNumber,
      })
    }
  }

  async sendReminder(appointmentId: string, userProfile: UserProfile): Promise<{ message: string }> {
    try {
      const appointment = await this.appointmentsRepository.getAppointment({
        appointmentId,
        orgId: userProfile.orgId,
        status: AppointmentStatus.PENDING,
      })
      if (!appointment) {
        throw badRequest('Appointment not found or already completed')
      }

      const userInfo = await this.getUserNameAndMobileNumberOfUser(
        pick(appointment, ['leadId', 'patientId', 'referenceId']) as any,
        userProfile.orgId,
      )
      if (!userInfo) {
        throw badRequest('Patient/Lead not found for this appointment')
      }

      const orgConfig = await OrganizationConfigurationService.Instance.getOrganizationConfiguration(userProfile.orgId)
      const reminderTemplate =
        orgConfig.appointmentInformation?.[userInfo.language]?.[AppointmentTemplateType.APPOINTMENT_REMINDER]

      if (!reminderTemplate || reminderTemplate.isEnabled === false) {
        return { message: 'Appointment reminder template not configured or disabled, skipping' }
      }

      const startTimeOnly = moment(appointment.startDate).tz('Asia/Kolkata').format('h:mm A')

      await this.sendAppointmentReminderToPatient(
        userInfo,
        appointment as any,
        startTimeOnly,
        reminderTemplate,
        userProfile,
        orgConfig,
      )

      return { message: 'Appointment reminder sent successfully' }
    } catch (error: any) {
      loggerProvider.logger.error('sendReminder_Error', {
        error: error.message,
        stack: error.stack,
        appointmentId,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  /**
   * Called by MongoDB trigger via KEY_VALID-secured endpoint.
   * Receives appointmentId + minutesBefore tier, sends WhatsApp reminder,
   * and updates remindersSent for that specific tier.
   * All scheduling logic lives in the trigger.
   */
  async sendReminderByAppointmentId(
    appointmentId: string,
    minutesBefore: number,
    direction: string = 'BEFORE',
  ): Promise<{ message: string; remindersSent: { minutesBefore: number; count: number }[] }> {
    try {
      const appointment = await this.appointmentsRepository.getAppointment({
        _id: toObjectId(appointmentId),
        status: AppointmentStatus.PENDING,
      })
      if (!appointment) {
        throw badRequest('Appointment not found or not in PENDING status')
      }

      const orgId = appointment.orgId?.toString()
      if (!orgId) {
        throw badRequest('Appointment has no orgId')
      }

      const userInfo = await this.getUserNameAndMobileNumberOfUser(
        pick(appointment, ['leadId', 'patientId', 'referenceId']) as any,
        orgId,
      )
      if (!userInfo || !userInfo.mobileNumber) {
        throw badRequest('Patient/Lead not found or has no mobile number')
      }

      const orgConfig = await OrganizationConfigurationService.Instance.getOrganizationConfiguration(orgId)

      // Post/after-appointment reminders use MISSED_APPOINTMENT; pre uses APPOINTMENT_REMINDER.
      const isPostReminder = direction === 'AFTER' || direction === 'POST'
      const templateType = isPostReminder
        ? AppointmentTemplateType.MISSED_APPOINTMENT
        : AppointmentTemplateType.APPOINTMENT_REMINDER

      const reminderTemplate =
        orgConfig.appointmentInformation?.[userInfo.language]?.[templateType]

      if (!reminderTemplate || reminderTemplate.isEnabled === false) {
        return {
          message: `${templateType} template not configured or disabled, skipping`,
          remindersSent: (appointment as any).remindersSent || [],
        }
      }

      const startDateOnly = moment(appointment.startDate).tz('Asia/Kolkata').format('DD MMM YYYY')
      const startTimeOnly = moment(appointment.startDate).tz('Asia/Kolkata').format('h:mm A')

      const systemUserProfile: UserProfile = {
        userId: null,
        roles: [],
        orgId,
        sessionId: null,
        isActive: true,
      } as UserProfile

      if (isPostReminder) {
        await this.sendMissedAppointmentToPatient(
          userInfo,
          appointment as any,
          startDateOnly,
          startTimeOnly,
          reminderTemplate,
          systemUserProfile,
          orgConfig,
        )
      } else {
        await this.sendAppointmentReminderToPatient(
          userInfo,
          appointment as any,
          startTimeOnly,
          reminderTemplate,
          systemUserProfile,
          orgConfig,
        )
      }

      // Update remindersSent for this specific tier
      const remindersSent: { minutesBefore: number; count: number }[] = (appointment as any).remindersSent || []
      const existingTier = remindersSent.find((r: any) => r.minutesBefore === minutesBefore)

      if (existingTier) {
        // Increment count for existing tier
        await this.appointmentsRepository.updateAppointment(
          { _id: toObjectId(appointmentId), 'remindersSent.minutesBefore': minutesBefore } as any,
          { $inc: { 'remindersSent.$.count': 1 } } as any,
        )
        existingTier.count += 1
      } else {
        // Add new tier entry
        await this.appointmentsRepository.updateAppointment(
          { _id: toObjectId(appointmentId) } as any,
          { $push: { remindersSent: { minutesBefore, count: 1 } } } as any,
        )
        remindersSent.push({ minutesBefore, count: 1 })
      }

      return {
        message: 'Reminder sent successfully',
        remindersSent,
      }
    } catch (error: any) {
      loggerProvider.logger.error('sendReminderByAppointmentId_Error', {
        error: error.message,
        stack: error.stack,
        appointmentId,
        minutesBefore,
      })
      throw error
    }
  }

  private generateMeetingLinkIfNeeded(appointmentMode?: string, existingMeetingLink?: string): string | undefined {
    if (appointmentMode === AppointmentMode.VIDEO_CALL || appointmentMode === AppointmentMode.VOICE_CALL) {
      return existingMeetingLink || generateJitsiMeetingLink()
    }
    return undefined
  }

  public static get Instance() {
    if (isNil(this.instance)) this.instance = new this()
    return this.instance
  }
}
