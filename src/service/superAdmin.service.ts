import { isNil, badRequest, getStartEndDate } from '../utils'
import { getMongoSearchQuery } from '../utils/mongoOperator'
import { AppointmentStatus, UserProfile } from '../typings'
import { pick } from 'lodash'
import { UserService } from './user.service'
import { LeadService } from './lead.service'
import { PermissionService } from './permission.service'
import { OrganizationConfigurationService } from './organizationConfiguration.service'
import { WhatsappApiResponseService } from './whatsappApiResponse.service'
import { OrganizationMasterDataService } from './organizationMasterData.service'
import { AIErrorService } from './aiError.service'
import { PatientService } from './patient.service'
import { AppointmentService } from './appointment.service'
import { DoctorService } from './doctor.service'
import { MongoLeadActivityRepository, MongoOrgMediaRepository, toObjectId, OrganizationMasterData, SOPTaskTemplate } from '@anantai/common'
import { LoggerProvider } from '../provider/logger.provider'
import { S3Service } from './aws/s3.service'
import { awsConfigurationKey } from '../config'

const loggerProvider = LoggerProvider.Instance

export class SuperAdminService {
  private static instance: SuperAdminService
  private readonly userService: UserService
  private readonly leadService: LeadService
  private readonly permissionService: PermissionService
  private readonly organizationConfigurationService: OrganizationConfigurationService
  private readonly whatsappApiResponseService: WhatsappApiResponseService
  private readonly organizationMasterDataService: OrganizationMasterDataService
  private readonly aiErrorService: AIErrorService
  private readonly patientService: PatientService
  private readonly appointmentService: AppointmentService
  private readonly doctorService: DoctorService
  private readonly leadActivityRepository: MongoLeadActivityRepository
  private readonly orgMediaRepository: MongoOrgMediaRepository
  private readonly s3Service: S3Service

  constructor() {
    this.userService = UserService.Instance
    this.leadService = LeadService.Instance
    this.permissionService = PermissionService.Instance
    this.organizationConfigurationService = OrganizationConfigurationService.Instance
    this.whatsappApiResponseService = WhatsappApiResponseService.Instance
    this.organizationMasterDataService = OrganizationMasterDataService.Instance
    this.aiErrorService = AIErrorService.Instance
    this.patientService = PatientService.Instance
    this.appointmentService = AppointmentService.Instance
    this.doctorService = DoctorService.Instance
    this.leadActivityRepository = new MongoLeadActivityRepository()
    this.orgMediaRepository = new MongoOrgMediaRepository()
    this.s3Service = S3Service.Instance
  }

  public static get Instance(): SuperAdminService {
    if (isNil(this.instance)) this.instance = new SuperAdminService()
    return this.instance
  }

  // ==================== ORGANIZATIONS ====================

  async getAllOrganizationsWithUsers() {
    return await this.userService.getAllOrganizationsWithUsers()
  }

  async getAllUsers() {
    return await this.userService.getAllUsersForSuperAdmin()
  }

  async deleteUser(userId: string, userProfile: UserProfile) {
    await this.organizationConfigurationService.checkDeleteAllowed(userProfile.orgId)
    return await this.userService.softDeleteUser(userId, userProfile)
  }

  async disableOrganization(orgId: string, userProfile: UserProfile) {
    return await this.userService.toggleOrganizationStatus(orgId, false, userProfile)
  }

  async enableOrganization(orgId: string, userProfile: UserProfile) {
    return await this.userService.toggleOrganizationStatus(orgId, true, userProfile)
  }

  async getLeadsByOrganization(orgId: string) {
    return await this.leadService.getLeadsByOrgIdForSuperAdmin(orgId)
  }

  async getPatientsByOrganization(orgId: string) {
    return await this.patientService.getPatientsByOrgIdForSuperAdmin(orgId)
  }

  async deleteLead(mobileNumber: string, orgId: string, userProfile: UserProfile) {
    await this.organizationConfigurationService.checkDeleteAllowed(orgId)
    return await this.leadService.deleteLead(mobileNumber, { ...userProfile, orgId })
  }

  async deletePatient(patientId: string, orgId: string) {
    await this.organizationConfigurationService.checkDeleteAllowed(orgId)
    return await this.patientService.deletePatient(patientId, orgId)
  }

  // ==================== DOCTORS ====================

  async getDoctorsByOrgId(orgId: string) {
    const doctors = await this.doctorService.listDoctors({ orgId: toObjectId(orgId), isDelete: false, isActive: true })
    return { data: doctors }
  }

  // ==================== APPOINTMENTS ====================

  async createAppointment(body: any, userProfile: UserProfile) {
    const userInfo = await this.appointmentService.getUserNameAndMobileNumberOfUser(
      { referenceId: body.mobileNumber },
      body.orgId,
    )
    if (!userInfo) {
      throw badRequest('Invalid request')
    }
    const response = await this.appointmentService.saveAppointmentForSuperAdmin({
      ...body,
      ...getStartEndDate(body.appointmentDate),
      orgId: body.orgId,
      ...pick(userInfo, ['leadId', 'referenceId']),
      createdBy: userProfile.userId,
      updatedBy: userProfile.userId,
      createdAt: new Date(),
      updatedAt: new Date(),
      status: body.status || AppointmentStatus.PENDING,
    } as any)
    return response
  }

  // ==================== ORGANIZATION MANAGEMENT ====================

  async createOrganization(body: any, userProfile: UserProfile) {
    return await this.userService.addOrigination(body, userProfile)
  }

  async getOrganizationConfiguration(orgId: string) {
    return await this.organizationConfigurationService.getOrganizationConfigurationFromDb(orgId)
  }

  async updateOrganizationConfiguration(orgId: string, body: any, userProfile: UserProfile) {
    return await this.organizationConfigurationService.createOrganizationConfiguration(body, {
      ...userProfile,
      orgId,
    })
  }

  // ==================== ROLES ====================

  async getAllRoles() {
    return await this.permissionService.getAllRolesForSuperAdmin()
  }

  async updateRoleDescription(roleId: string, description: string) {
    return await this.permissionService.updateRoleDescription(roleId, description)
  }

  async updateRole(roleId: string, body: any) {
    return await this.permissionService.updateRoleDetails(roleId, body)
  }

  // ==================== PERMISSIONS ====================

  async getAllPermissions() {
    return await this.permissionService.getAllPermissionsForSuperAdmin()
  }

  async updatePermissionDescription(permissionId: string, description: string) {
    return await this.permissionService.updatePermissionDescription(permissionId, description)
  }

  // ==================== WHATSAPP API RESPONSES ====================

  async getWhatsappApiResponses(query: any) {
    const page = Math.floor(query.skip / query.limit) + 1
    return await this.whatsappApiResponseService.getPaginated({
      page,
      limit: query.limit,
      mobileNumber: query.mobileNumber,
      eventName: query.eventName,
      status: query.status,
      orgId: query.orgId,
    })
  }

  async deleteWhatsappApiResponse(body: any) {
    if (!body.id && !body.mobileNumber && !body.daysOld && !body.hoursOld) {
      throw new Error('Either id, mobileNumber, daysOld, or hoursOld must be provided')
    }

    if (body.id) {
      const deletedCount = await this.whatsappApiResponseService.deleteById(body.id)
      return { success: true, deletedCount, deletedBy: 'id' }
    }

    if (body.mobileNumber) {
      if (!body.orgId) {
        throw new Error('orgId is required when deleting by mobileNumber')
      }
      const deletedCount = await this.whatsappApiResponseService.deleteByMobileNumber(body.mobileNumber, body.orgId)
      return { success: true, deletedCount, deletedBy: 'mobileNumber' }
    }

    if (body.hoursOld) {
      const deletedCount = await this.whatsappApiResponseService.deleteByHoursRange(body.hoursOld, body.orgId)
      return { success: true, deletedCount, deletedBy: 'hoursRange', hoursOld: body.hoursOld }
    }

    if (body.daysOld) {
      const deletedCount = await this.whatsappApiResponseService.deleteByDateRange(body.daysOld, body.orgId)
      return { success: true, deletedCount, deletedBy: 'dateRange', daysOld: body.daysOld }
    }

    return { success: false, message: 'No valid delete criteria provided' }
  }

  // ==================== ORGANIZATION MASTER DATA ====================

  async getOrganizationMasterData(orgId: string) {
    return await this.organizationMasterDataService.get(orgId)
  }

  async updateOrganizationMasterData(orgId: string, body: any, userProfile: UserProfile) {
    return await this.organizationMasterDataService.update(orgId, body, userProfile)
  }

  async addMasterDataItem(orgId: string, field: any, item: any, userProfile: UserProfile) {
    return await this.organizationMasterDataService.addItem(orgId, field, item, userProfile)
  }

  async removeMasterDataItem(orgId: string, field: any, itemId: string, userProfile: UserProfile) {
    return await this.organizationMasterDataService.removeItem(orgId, field, itemId, userProfile)
  }

  async seedMasterData(orgId: string, userId: string) {
    await this.organizationMasterDataService.seedDefaults(orgId, userId)
    return { message: 'Default master data seeded successfully' }
  }

  // ==================== AI ERRORS ====================

  async getAIErrors(query: any) {
    const page = Math.floor(query.skip / query.limit) + 1
    return await this.aiErrorService.getPaginated({
      page,
      limit: query.limit,
      trackingId: query.trackingId,
      agentUrl: query.agentUrl,
      socialId: query.socialId,
      isResolved: query.isResolved,
      orgId: query.orgId,
      errorMessage: query.errorMessage,
    })
  }

  async searchAIErrorsByTrackingId(trackingId: string) {
    const errors = await this.aiErrorService.getByTrackingId(trackingId)
    return { data: errors, total: errors.length }
  }

  async getAIErrorById(id: string) {
    const error = await this.aiErrorService.getById(id)
    if (!error) {
      throw new Error('AI Error not found')
    }
    return error
  }

  async updateAIError(id: string, body: any) {
    const updated = await this.aiErrorService.update(id, body)
    if (!updated) {
      throw new Error('AI Error not found or update failed')
    }
    return { success: true, message: 'AI Error updated successfully' }
  }

  async resolveAIError(id: string) {
    const updated = await this.aiErrorService.update(id, { isResolved: true })
    if (!updated) {
      throw new Error('AI Error not found or update failed')
    }
    return { success: true, message: 'AI Error marked as resolved' }
  }

  async deleteAIErrors(body: any) {
    if ((!body.daysOld || body.daysOld < 1) && (!body.hoursOld || body.hoursOld < 1)) {
      throw new Error('Either daysOld or hoursOld must be provided and greater than 0')
    }

    if (body.hoursOld && body.hoursOld >= 1) {
      const deletedCount = await this.aiErrorService.deleteByHoursRange(body.hoursOld, body.orgId)
      return { success: true, deletedCount, hoursOld: body.hoursOld, orgId: body.orgId }
    }

    const deletedCount = await this.aiErrorService.deleteByDateRange(body.daysOld!, body.orgId)
    return { success: true, deletedCount, daysOld: body.daysOld, orgId: body.orgId }
  }

  // ==================== LEAD ACTIVITIES ====================

  async getLeadActivities(query: any) {
    const page = Math.floor(query.skip / query.limit) + 1
    const filter: any = {}
    if (query.leadId) filter.leadId = toObjectId(query.leadId)
    if (query.orgId) filter.orgId = toObjectId(query.orgId)
    if (query.apiSource) filter.apiSource = query.apiSource
    if (query.parentMethod) filter.parentMethod = query.parentMethod
    if (query.search) {
      Object.assign(filter, getMongoSearchQuery(query.search, ['parentMethod', 'apiSource']))
    }
    const total = await this.leadActivityRepository.countDocuments(filter)
    const data = await this.leadActivityRepository.getLeadActivities(filter, {
      skip: (page - 1) * query.limit,
      limit: query.limit,
      sort: { createdAt: -1 },
    })
    return { data, total, page, limit: query.limit, totalPages: Math.ceil(total / query.limit) }
  }

  async getLeadActivityById(id: string) {
    const activity = await this.leadActivityRepository.findById(String(id))
    if (!activity) {
      throw new Error('Lead Activity not found')
    }
    return activity
  }

  async getLeadActivitiesByLeadId(leadId: string, query: any) {
    const page = Math.floor(query.skip / query.limit) + 1
    const filter: any = { leadId: toObjectId(leadId) }
    if (query.orgId) filter.orgId = toObjectId(query.orgId)
    const total = await this.leadActivityRepository.countDocuments(filter)
    const data = await this.leadActivityRepository.getLeadActivities(filter, {
      skip: (page - 1) * query.limit,
      limit: query.limit,
      sort: { createdAt: -1 },
    })
    return { data, total, page, limit: query.limit, totalPages: Math.ceil(total / query.limit) }
  }

  async deleteLeadActivities(body: any) {
    if (!body.id && !body.ids && !body.leadId && !body.daysOld && !body.hoursOld) {
      throw new Error('Either id, ids, leadId, daysOld, or hoursOld must be provided')
    }

    if (body.id) {
      const result = await this.leadActivityRepository.removeLeadActivity({ _id: toObjectId(body.id) })
      return { success: true, deletedCount: result.deletedCount, deletedBy: 'id' }
    }

    if (body.ids && body.ids.length > 0) {
      const result = await this.leadActivityRepository.removeLeadActivity({
        _id: { $in: body.ids.map(toObjectId) } as any,
      })
      return { success: true, deletedCount: result.deletedCount, deletedBy: 'ids' }
    }

    if (body.leadId) {
      const filter: any = { leadId: toObjectId(body.leadId) }
      if (body.orgId) filter.orgId = toObjectId(body.orgId)
      const result = await this.leadActivityRepository.removeLeadActivity(filter)
      return { success: true, deletedCount: result.deletedCount, deletedBy: 'leadId' }
    }

    if (body.hoursOld) {
      const cutoff = new Date(Date.now() - body.hoursOld * 60 * 60 * 1000)
      const filter: any = { createdAt: { $lt: cutoff } }
      if (body.orgId) filter.orgId = toObjectId(body.orgId)
      const result = await this.leadActivityRepository.removeLeadActivity(filter)
      return { success: true, deletedCount: result.deletedCount, deletedBy: 'hoursRange', hoursOld: body.hoursOld }
    }

    if (body.daysOld) {
      const cutoff = new Date(Date.now() - body.daysOld * 24 * 60 * 60 * 1000)
      const filter: any = { createdAt: { $lt: cutoff } }
      if (body.orgId) filter.orgId = toObjectId(body.orgId)
      const result = await this.leadActivityRepository.removeLeadActivity(filter)
      return { success: true, deletedCount: result.deletedCount, deletedBy: 'dateRange', daysOld: body.daysOld }
    }

    return { success: false, message: 'No valid delete criteria provided' }
  }

  // ==================== Default Patient Tasks ====================

  async getDefaultPatientTasks(orgId: string) {
    try {
      const masterData = await this.organizationMasterDataService.get(orgId) as any
      return { data: masterData?.defaultPatientTasks || [] }
    } catch (error: any) {
      loggerProvider.logger.error('getDefaultPatientTasks_Error', { error: error.message, orgId })
      throw error
    }
  }

  async saveDefaultPatientTasks(orgId: string, tasks: any[], userProfile: UserProfile) {
    try {
      await OrganizationMasterData.updateOne(
        { orgId: toObjectId(orgId) },
        { $set: { defaultPatientTasks: tasks, updatedBy: toObjectId(userProfile.userId) } },
      )
      return { message: 'Default patient tasks saved successfully', data: tasks }
    } catch (error: any) {
      loggerProvider.logger.error('saveDefaultPatientTasks_Error', { error: error.message, orgId })
      throw error
    }
  }

  // ==================== Treatment Prerequisites ====================

  async getTreatmentPrerequisites(orgId: string) {
    try {
      const masterData = await this.organizationMasterDataService.get(orgId) as any
      return { data: masterData?.treatmentPrerequisiteConfig || [] }
    } catch (error: any) {
      loggerProvider.logger.error('getTreatmentPrerequisites_Error', { error: error.message, orgId })
      throw error
    }
  }

  async saveTreatmentPrerequisites(orgId: string, config: any[], userProfile: UserProfile) {
    try {
      await OrganizationMasterData.updateOne(
        { orgId: toObjectId(orgId) },
        { $set: { treatmentPrerequisiteConfig: config, updatedBy: toObjectId(userProfile.userId) } },
      )
      return { message: 'Treatment prerequisites config saved successfully', data: config }
    } catch (error: any) {
      loggerProvider.logger.error('saveTreatmentPrerequisites_Error', { error: error.message, orgId })
      throw error
    }
  }

  // ==================== SOP Task Template Form Config ====================

  async updateSOPTaskTemplateFormConfig(taskTemplateId: string, formConfig: any, userProfile: UserProfile) {
    try {
      await SOPTaskTemplate.updateOne(
        { _id: toObjectId(taskTemplateId) },
        { $set: { formConfig, updatedBy: toObjectId(userProfile.userId) } },
      )
      return { message: 'Form config updated successfully' }
    } catch (error: any) {
      loggerProvider.logger.error('updateSOPTaskTemplateFormConfig_Error', { error: error.message, taskTemplateId })
      throw error
    }
  }

  // ==================== ORGANIZATION MEDIA ====================

  async getMediaUploadUrl(orgId: string, fileName: string, contentType: string) {
    try {
      const timestamp = Date.now()
      const sanitizedFileName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_')
      const s3Key = `org-media/${orgId}/${timestamp}-${sanitizedFileName}`
      const uploadUrl = await this.s3Service.getPublicUploadSignedUrl(s3Key, contentType)
      const publicUrl = `${awsConfigurationKey.s3Config.publicUrl}/${s3Key}`
      return { uploadUrl, s3Key, publicUrl }
    } catch (error: any) {
      loggerProvider.logger.error('getMediaUploadUrl_Error', { error: error.message, orgId, fileName })
      throw error
    }
  }

  async confirmMediaUpload(orgId: string, data: any, userProfile: UserProfile) {
    try {
      const category = this.detectCategory(data.contentType)
      const media = await this.orgMediaRepository.saveOrgMedia({
        orgId: toObjectId(orgId) as any,
        fileName: data.fileName,
        fileType: data.contentType,
        s3Key: data.s3Key,
        publicUrl: data.publicUrl,
        description: data.description || '',
        category: data.category || category,
        isDelete: false,
        createdBy: toObjectId(userProfile.userId) as any,
        updatedBy: toObjectId(userProfile.userId) as any,
      })
      return { message: 'Media uploaded successfully', data: media }
    } catch (error: any) {
      loggerProvider.logger.error('confirmMediaUpload_Error', { error: error.message, orgId })
      throw error
    }
  }

  async getOrgMediaList(orgId: string, category?: string) {
    try {
      const query: any = { orgId: toObjectId(orgId), isDelete: false }
      if (category) query.category = category
      const data = await this.orgMediaRepository.getOrgMediaList(query, { sort: { createdAt: -1 } })
      return { data }
    } catch (error: any) {
      loggerProvider.logger.error('getOrgMediaList_Error', { error: error.message, orgId })
      throw error
    }
  }

  async deleteOrgMedia(mediaId: string, userProfile: UserProfile) {
    try {
      await this.orgMediaRepository.updateOrgMedia(
        { _id: toObjectId(mediaId) },
        { isDelete: true, updatedBy: toObjectId(userProfile.userId) as any },
      )
      return { message: 'Media deleted successfully' }
    } catch (error: any) {
      loggerProvider.logger.error('deleteOrgMedia_Error', { error: error.message, mediaId })
      throw error
    }
  }

  private detectCategory(contentType: string): string {
    if (contentType.startsWith('audio/')) return 'audio'
    if (contentType.startsWith('video/')) return 'video'
    if (contentType.startsWith('image/')) return 'image'
    return 'document'
  }
}
