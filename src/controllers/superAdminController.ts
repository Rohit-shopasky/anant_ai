import { JsonController, Get, Delete, Post, Param, Body, Put, QueryParam, QueryParams } from 'routing-controllers'
import { SuperAdminService } from '../service'
import { Authorize, CurrentUser } from '../decorators'
import { Role, UserProfile } from '../typings'
import { OpenAPI } from 'routing-controllers-openapi'
import {
  RegisterOrganizationDto,
  UpdateRoleDescriptionDto,
  UpdatePermissionDescriptionDto,
  UpdateRoleDto,
  CreateOrganizationConfigurationDto,
  DeleteLeadForSuperAdminDto,
  DeletePatientForSuperAdminDto,
  GetWhatsappApiResponseQueryDto,
  DeleteWhatsappApiResponseDto,
  UpdateOrganizationMasterDataDto,
  AddMasterDataItemDto,
  RemoveMasterDataItemDto,
  GetAIErrorQueryDto,
  UpdateAIErrorDto,
  DeleteAIErrorDto,
  GetLeadActivityQueryDto,
  DeleteLeadActivityDto,
  SuperAdminCreateAppointmentDto,
  GetMediaUploadUrlDto,
  ConfirmMediaUploadDto,
  DeleteOrgMediaDto,
} from '../dto'

@JsonController('/super-admin')
export class SuperAdminController {
  private service = SuperAdminService.Instance

  @Get('/organizations')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Get all organizations with users',
    description: 'Returns all organizations with their users. Only accessible by Super Admin.',
    tags: ['SuperAdmin'],
  })
  async getAllOrganizationsWithUsers(@CurrentUser() _userProfile: UserProfile) {
    return await this.service.getAllOrganizationsWithUsers()
  }

  @Get('/users')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Get all users',
    description: 'Returns all users across all organizations. Only accessible by Super Admin.',
    tags: ['SuperAdmin'],
  })
  async getAllUsers(@CurrentUser() _userProfile: UserProfile) {
    return await this.service.getAllUsers()
  }

  @Delete('/user/:userId')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Delete user (soft delete)',
    description:
      'Soft deletes a user by setting isDelete to true. Only accessible by Super Admin. Cannot delete super admin users.',
    tags: ['SuperAdmin'],
  })
  async deleteUser(@Param('userId') userId: string, @CurrentUser() userProfile: UserProfile) {
    return await this.service.deleteUser(userId, userProfile)
  }

  @Post('/organization/:orgId/disable')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Disable organization',
    description:
      'Disables an organization and all its users. Users will not be able to login. Only accessible by Super Admin.',
    tags: ['SuperAdmin'],
  })
  async disableOrganization(@Param('orgId') orgId: string, @CurrentUser() userProfile: UserProfile) {
    return await this.service.disableOrganization(orgId, userProfile)
  }

  @Post('/organization/:orgId/enable')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Enable organization',
    description: 'Enables an organization and all its users. Only accessible by Super Admin.',
    tags: ['SuperAdmin'],
  })
  async enableOrganization(@Param('orgId') orgId: string, @CurrentUser() userProfile: UserProfile) {
    return await this.service.enableOrganization(orgId, userProfile)
  }

  @Get('/organization/:orgId/leads')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Get leads by organization',
    description: 'Returns all leads for a specific organization. Only accessible by Super Admin.',
    tags: ['SuperAdmin'],
  })
  async getLeadsByOrganization(@Param('orgId') orgId: string, @CurrentUser() _userProfile: UserProfile) {
    return await this.service.getLeadsByOrganization(orgId)
  }

  @Get('/organization/:orgId/patients')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Get patients by organization',
    description: 'Returns all patients for a specific organization. Only accessible by Super Admin.',
    tags: ['SuperAdmin'],
  })
  async getPatientsByOrganization(@Param('orgId') orgId: string, @CurrentUser() _userProfile: UserProfile) {
    return await this.service.getPatientsByOrganization(orgId)
  }

  @Delete('/lead')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Delete lead',
    description: 'Permanently deletes a lead by mobile number and organization ID. Only accessible by Super Admin.',
    tags: ['SuperAdmin'],
  })
  async deleteLead(@Body() body: DeleteLeadForSuperAdminDto, @CurrentUser() userProfile: UserProfile) {
    return await this.service.deleteLead(body.mobileNumber, body.orgId, userProfile)
  }

  @Delete('/patient')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Delete patient and all related records',
    description:
      'Permanently deletes a patient and all related records (treatment plans, cycles, monitoring records, lab tests, medication protocols, cycle documents, workflow tasks, reports, patient histories, activities, tasks, appointments, call activities). Leads are NOT deleted but their patientId is nullified. Only accessible by Super Admin. Disabled in production.',
    tags: ['SuperAdmin'],
  })
  async deletePatient(@Body() body: DeletePatientForSuperAdminDto, @CurrentUser() _userProfile: UserProfile) {
    return await this.service.deletePatient(body.patientId, body.orgId)
  }

  // ==================== DOCTORS ====================

  @Get('/doctors/:orgId')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Get doctors for an organization',
    tags: ['SuperAdmin - Doctors'],
  })
  async getDoctorsByOrgId(@Param('orgId') orgId: string) {
    return await this.service.getDoctorsByOrgId(orgId)
  }

  // ==================== SUPER ADMIN APPOINTMENTS ====================

  @Post('/appointment')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Create appointment without validation',
    description:
      'Creates an appointment for any organization without date validation, overlap checks, or notifications. Allows past dates. Only accessible by Super Admin.',
    tags: ['SuperAdmin - Appointments'],
  })
  async createAppointmentForSuperAdmin(
    @Body() body: SuperAdminCreateAppointmentDto,
    @CurrentUser() userProfile: UserProfile,
  ) {
    return await this.service.createAppointment(body, userProfile)
  }

  // ==================== ORGANIZATION MANAGEMENT ====================

  @Post('/organization')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Create a new organization',
    description: 'Creates a new organization with admin user. Only accessible by Super Admin.',
    tags: ['SuperAdmin - Organizations'],
  })
  async createOrganization(@Body() body: RegisterOrganizationDto, @CurrentUser() userProfile: UserProfile) {
    return await this.service.createOrganization(body, userProfile)
  }

  @Get('/organization/:orgId/configuration')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Get organization configuration',
    description: 'Returns the configuration for a specific organization. Only accessible by Super Admin.',
    tags: ['SuperAdmin - Organizations'],
  })
  async getOrganizationConfiguration(@Param('orgId') orgId: string, @CurrentUser() _userProfile: UserProfile) {
    return await this.service.getOrganizationConfiguration(orgId)
  }

  @Put('/organization/:orgId/configuration')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Update organization configuration',
    description: 'Updates the configuration for a specific organization. Only accessible by Super Admin.',
    tags: ['SuperAdmin - Organizations'],
  })
  async updateOrganizationConfiguration(
    @Param('orgId') orgId: string,
    @Body() body: CreateOrganizationConfigurationDto,
    @CurrentUser() userProfile: UserProfile,
  ) {
    return await this.service.updateOrganizationConfiguration(orgId, body, userProfile)
  }

  // ==================== ROLES MANAGEMENT ====================

  @Get('/roles')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Get all roles',
    description: 'Returns all roles in the system. Only accessible by Super Admin.',
    tags: ['SuperAdmin - Roles'],
  })
  async getAllRoles(@CurrentUser() _userProfile: UserProfile) {
    return await this.service.getAllRoles()
  }

  @Put('/role/:roleId/description')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Update role description',
    description: 'Updates the description of a role. Only accessible by Super Admin.',
    tags: ['SuperAdmin - Roles'],
  })
  async updateRoleDescription(
    @Param('roleId') roleId: string,
    @Body() body: UpdateRoleDescriptionDto,
    @CurrentUser() _userProfile: UserProfile,
  ) {
    return await this.service.updateRoleDescription(roleId, body.description)
  }

  @Put('/role/:roleId')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Update role details',
    description: 'Updates role name, roleKey, and description. Only accessible by Super Admin.',
    tags: ['SuperAdmin - Roles'],
  })
  async updateRole(
    @Param('roleId') roleId: string,
    @Body() body: UpdateRoleDto,
    @CurrentUser() _userProfile: UserProfile,
  ) {
    return await this.service.updateRole(roleId, body)
  }

  // ==================== PERMISSIONS MANAGEMENT ====================

  @Get('/permissions')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Get all permissions',
    description: 'Returns all permissions in the system. Only accessible by Super Admin.',
    tags: ['SuperAdmin - Permissions'],
  })
  async getAllPermissions(@CurrentUser() _userProfile: UserProfile) {
    return await this.service.getAllPermissions()
  }

  @Put('/permission/:permissionId/description')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Update permission description',
    description: 'Updates the description of a permission. Only accessible by Super Admin.',
    tags: ['SuperAdmin - Permissions'],
  })
  async updatePermissionDescription(
    @Param('permissionId') permissionId: string,
    @Body() body: UpdatePermissionDescriptionDto,
    @CurrentUser() _userProfile: UserProfile,
  ) {
    return await this.service.updatePermissionDescription(permissionId, body.description)
  }

  // ==================== WHATSAPP API RESPONSES ====================

  @Get('/whatsapp-api-responses')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Get WhatsApp API responses with pagination',
    description:
      'Returns paginated WhatsApp API responses with search filters for mobile number and event name. Only accessible by Super Admin.',
    tags: ['SuperAdmin - WhatsApp'],
  })
  async getWhatsappApiResponses(
    @QueryParams() query: GetWhatsappApiResponseQueryDto,
    @CurrentUser() _userProfile: UserProfile,
  ) {
    return await this.service.getWhatsappApiResponses(query)
  }

  @Delete('/whatsapp-api-response')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Delete WhatsApp API response',
    description:
      'Permanently deletes WhatsApp API response(s) by ID, mobile number, or date range. Only accessible by Super Admin.',
    tags: ['SuperAdmin - WhatsApp'],
  })
  async deleteWhatsappApiResponse(
    @Body() body: DeleteWhatsappApiResponseDto,
    @CurrentUser() _userProfile: UserProfile,
  ) {
    return await this.service.deleteWhatsappApiResponse(body)
  }

  // ==================== ORGANIZATION MASTER DATA ====================

  @Get('/organization/:orgId/master-data')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Get organization master data',
    description:
      'Returns master data (activityType, logoUrl, leadSource, etc.) for an organization. Only accessible by Super Admin.',
    tags: ['SuperAdmin - Master Data'],
  })
  async getOrganizationMasterData(@Param('orgId') orgId: string, @CurrentUser() _userProfile: UserProfile) {
    return await this.service.getOrganizationMasterData(orgId)
  }

  @Put('/organization/:orgId/master-data')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Update organization master data',
    description:
      'Updates master data fields (activityType, logoUrl, leadSource, etc.). Only accessible by Super Admin.',
    tags: ['SuperAdmin - Master Data'],
  })
  async updateOrganizationMasterData(
    @Param('orgId') orgId: string,
    @Body() body: UpdateOrganizationMasterDataDto,
    @CurrentUser() userProfile: UserProfile,
  ) {
    return await this.service.updateOrganizationMasterData(orgId, body, userProfile)
  }

  @Post('/organization/:orgId/master-data/add-item')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Add item to master data array',
    description:
      'Adds a new item {id, title} to an array field (activityType, leadSource, etc.). Only accessible by Super Admin.',
    tags: ['SuperAdmin - Master Data'],
  })
  async addMasterDataItem(
    @Param('orgId') orgId: string,
    @Body() body: AddMasterDataItemDto,
    @CurrentUser() userProfile: UserProfile,
  ) {
    return await this.service.addMasterDataItem(orgId, body.field, body.item, userProfile)
  }

  @Post('/organization/:orgId/master-data/remove-item')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Remove item from master data array',
    description: 'Removes an item by id from an array field. Only accessible by Super Admin.',
    tags: ['SuperAdmin - Master Data'],
  })
  async removeMasterDataItem(
    @Param('orgId') orgId: string,
    @Body() body: RemoveMasterDataItemDto,
    @CurrentUser() userProfile: UserProfile,
  ) {
    return await this.service.removeMasterDataItem(orgId, body.field, body.itemId, userProfile)
  }

  @Post('/organization/:orgId/master-data/seed')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Seed default master data',
    description:
      'Seeds default master data (activity types, etc.) for an organization. Only accessible by Super Admin.',
    tags: ['SuperAdmin - Master Data'],
  })
  async seedMasterData(@Param('orgId') orgId: string, @CurrentUser() userProfile: UserProfile) {
    return await this.service.seedMasterData(orgId, userProfile.userId as string)
  }

  // ==================== AI ERRORS MANAGEMENT ====================

  @Get('/ai-errors')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Get AI errors with pagination',
    description:
      'Returns paginated AI errors with search filters for trackingId, agentUrl, socialId, isResolved, orgId, and errorMessage. Only accessible by Super Admin.',
    tags: ['SuperAdmin - AI Errors'],
  })
  async getAIErrors(@QueryParams() query: GetAIErrorQueryDto, @CurrentUser() _userProfile: UserProfile) {
    return await this.service.getAIErrors(query)
  }

  @Get('/ai-errors/search/:trackingId')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Search AI errors by tracking ID',
    description:
      'Returns all AI errors matching the tracking ID across all organizations. Only accessible by Super Admin.',
    tags: ['SuperAdmin - AI Errors'],
  })
  async searchAIErrorsByTrackingId(@Param('trackingId') trackingId: string, @CurrentUser() _userProfile: UserProfile) {
    return await this.service.searchAIErrorsByTrackingId(trackingId)
  }

  @Get('/ai-errors/:id')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Get AI error by ID',
    description: 'Returns a single AI error by its ID. Only accessible by Super Admin.',
    tags: ['SuperAdmin - AI Errors'],
  })
  async getAIErrorById(@Param('id') id: string, @CurrentUser() _userProfile: UserProfile) {
    return await this.service.getAIErrorById(id)
  }

  @Put('/ai-errors/:id')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Update AI error',
    description: 'Updates AI error details (mark as resolved, update error message). Only accessible by Super Admin.',
    tags: ['SuperAdmin - AI Errors'],
  })
  async updateAIError(@Param('id') id: string, @Body() body: UpdateAIErrorDto) {
    return await this.service.updateAIError(id, body)
  }

  @Post('/ai-errors/:id/resolve')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Mark AI error as resolved',
    description: 'Marks an AI error as resolved. Only accessible by Super Admin.',
    tags: ['SuperAdmin - AI Errors'],
  })
  async resolveAIError(@Param('id') id: string) {
    return await this.service.resolveAIError(id)
  }

  @Delete('/ai-errors')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Delete AI errors by date or hours range',
    description: 'Deletes AI error records older than specified days or hours. Only accessible by Super Admin.',
    tags: ['SuperAdmin - AI Errors'],
  })
  async deleteAIErrors(@Body() body: DeleteAIErrorDto, @CurrentUser() _userProfile: UserProfile) {
    return await this.service.deleteAIErrors(body)
  }

  // ==================== LEAD ACTIVITY MANAGEMENT ====================

  @Get('/lead-activities')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Get lead activities with pagination',
    description:
      'Returns paginated lead activities with search filters for leadId, orgId, apiSource, and parentMethod. Only accessible by Super Admin.',
    tags: ['SuperAdmin - Lead Activities'],
  })
  async getLeadActivities(@QueryParams() query: GetLeadActivityQueryDto, @CurrentUser() _userProfile: UserProfile) {
    return await this.service.getLeadActivities(query)
  }

  @Get('/lead-activities/:id')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Get lead activity by ID',
    description: 'Returns a single lead activity by its ID. Only accessible by Super Admin.',
    tags: ['SuperAdmin - Lead Activities'],
  })
  async getLeadActivityById(@Param('id') id: string, @CurrentUser() _userProfile: UserProfile) {
    return await this.service.getLeadActivityById(id)
  }

  @Get('/lead-activities/lead/:leadId')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Get lead activities by lead ID',
    description: 'Returns all lead activities for a specific lead. Only accessible by Super Admin.',
    tags: ['SuperAdmin - Lead Activities'],
  })
  async getLeadActivitiesByLeadId(
    @Param('leadId') leadId: string,
    @QueryParams() query: GetLeadActivityQueryDto,
    @CurrentUser() _userProfile: UserProfile,
  ) {
    return await this.service.getLeadActivitiesByLeadId(leadId, query)
  }

  @Delete('/lead-activities')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({
    summary: 'Delete lead activities',
    description:
      'Permanently deletes lead activity records by ID, IDs array, leadId, date range, or hours range. Only accessible by Super Admin.',
    tags: ['SuperAdmin - Lead Activities'],
  })
  async deleteLeadActivities(@Body() body: DeleteLeadActivityDto, @CurrentUser() _userProfile: UserProfile) {
    return await this.service.deleteLeadActivities(body)
  }

  // ==================== Default Patient Tasks ====================

  @Get('/organization/:orgId/default-patient-tasks')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({ summary: 'Get default patient tasks config', tags: ['SuperAdmin - Patient Tasks'] })
  async getDefaultPatientTasks(@Param('orgId') orgId: string) {
    return await this.service.getDefaultPatientTasks(orgId)
  }

  @Post('/organization/:orgId/default-patient-tasks')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({ summary: 'Save default patient tasks config', tags: ['SuperAdmin - Patient Tasks'] })
  async saveDefaultPatientTasks(@Param('orgId') orgId: string, @Body() body: { tasks: any[] }, @CurrentUser() userProfile: UserProfile) {
    return await this.service.saveDefaultPatientTasks(orgId, body.tasks, userProfile)
  }

  // ==================== Treatment Prerequisites Config ====================

  @Get('/organization/:orgId/treatment-prerequisites')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({ summary: 'Get treatment prerequisites config', tags: ['SuperAdmin - Treatment Prerequisites'] })
  async getTreatmentPrerequisites(@Param('orgId') orgId: string) {
    return await this.service.getTreatmentPrerequisites(orgId)
  }

  @Post('/organization/:orgId/treatment-prerequisites')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({ summary: 'Save treatment prerequisites config', tags: ['SuperAdmin - Treatment Prerequisites'] })
  async saveTreatmentPrerequisites(@Param('orgId') orgId: string, @Body() body: { config: any[] }, @CurrentUser() userProfile: UserProfile) {
    return await this.service.saveTreatmentPrerequisites(orgId, body.config, userProfile)
  }

  // ==================== SOP Task Template Form Config ====================

  @Put('/sop/task-templates/:taskTemplateId/form-config')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({ summary: 'Update form config for SOP task template', tags: ['SuperAdmin - SOP Form Config'] })
  async updateSOPTaskTemplateFormConfig(
    @Param('taskTemplateId') taskTemplateId: string,
    @Body() body: any,
    @CurrentUser() userProfile: UserProfile,
  ) {
    return await this.service.updateSOPTaskTemplateFormConfig(taskTemplateId, body, userProfile)
  }

  // ==================== ORGANIZATION MEDIA ====================

  @Post('/organization/:orgId/media/upload-url')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({ summary: 'Get presigned upload URL for org media', tags: ['SuperAdmin - Media'] })
  async getMediaUploadUrl(
    @Param('orgId') orgId: string,
    @Body() body: GetMediaUploadUrlDto,
    @CurrentUser() _userProfile: UserProfile,
  ) {
    return await this.service.getMediaUploadUrl(orgId, body.fileName, body.contentType)
  }

  @Post('/organization/:orgId/media/confirm')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({ summary: 'Confirm media upload and save to DB', tags: ['SuperAdmin - Media'] })
  async confirmMediaUpload(
    @Param('orgId') orgId: string,
    @Body() body: ConfirmMediaUploadDto,
    @CurrentUser() userProfile: UserProfile,
  ) {
    return await this.service.confirmMediaUpload(orgId, body, userProfile)
  }

  @Get('/organization/:orgId/media')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({ summary: 'Get all media for an organization', tags: ['SuperAdmin - Media'] })
  async getOrgMediaList(
    @Param('orgId') orgId: string,
    @QueryParam('category') category: string,
    @CurrentUser() _userProfile: UserProfile,
  ) {
    return await this.service.getOrgMediaList(orgId, category)
  }

  @Delete('/organization/media')
  @Authorize([Role.SUPER_ADMIN])
  @OpenAPI({ summary: 'Delete organization media (soft delete)', tags: ['SuperAdmin - Media'] })
  async deleteOrgMedia(
    @Body() body: DeleteOrgMediaDto,
    @CurrentUser() userProfile: UserProfile,
  ) {
    return await this.service.deleteOrgMedia(body.mediaId, userProfile)
  }
}
