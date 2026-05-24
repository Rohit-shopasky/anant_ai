import mongoose, { Document } from 'mongoose'

// ==================== User ====================
export interface IUserExotelCredentials {
  sipId: string
  sipSecret: string
  exotelUserId?: string
  registeredAt?: Date
  // Toggled by the agent's softphone widget. When false, pickAgentForIncomingCall
  // skips this user. Undefined / true → eligible.
  isAvailable?: boolean
  availabilityUpdatedAt?: Date
  // ── V2 user-mapping fields (populated by exotel.service.registerAgent) ──
  // Stored alongside sipId/sipSecret so the softphone has everything it
  // needs without re-hitting the Exotel API on every login. The published
  // mongoose schema in @anantai/common does not declare these paths yet,
  // so writes go through ExotelService via { strict: false }.
  deviceId?: string
  sipUsername?: string
  domain?: string
  status?: 'ACTIVE' | 'INACTIVE'
  lastValidatedAt?: Date
  // VirtualNumber currently bound to this agent on Exotel's side. On every
  // outbound call we compare this to the org's exotelConfiguration.virtualNumber
  // and, on mismatch, push the org value to Exotel so the recipient sees the
  // org-configured number (never a stale per-user one).
  lastSyncedVirtualNumber?: string
}

export interface IMongoUser extends Document {
  _id: mongoose.Types.ObjectId
  userId: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  roles: string[]
  mobileNumber: string
  countryCode?: string
  userName?: string
  email?: string
  isVerified: boolean
  orgId: mongoose.Types.ObjectId
  isMainAdmin: boolean
  isBlocked: boolean
  isActive: boolean
  isDelete: boolean
  lastLoginAt?: Date
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  exotel?: IUserExotelCredentials
  createdAt: Date
  updatedAt: Date
}

// ==================== Users Session ====================
export interface IMongoUsersSession extends Document {
  _id: mongoose.Types.ObjectId
  sessionId: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  userId: mongoose.Types.ObjectId
  deviceName?: string
  deviceType?: string
  deviceId?: string
  location?: string
  version?: string
  loginTime: Date
  expiresAt: Date
  isMainDevice: boolean
  isActive: boolean
  isDelete: boolean
  isBlocked: boolean
  latitude?: number
  longitude?: number
  isVerified: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Organization ====================
export interface IMongoOrganization extends Document {
  _id: mongoose.Types.ObjectId
  orgId: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  adminMobile: string
  adminEmail: string
  orgName?: string
  orgShortName?: string
  countryCode?: string
  description?: string
  isActive: boolean
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Patient ====================
export interface IMongoPatient extends Document {
  _id: mongoose.Types.ObjectId
  patientId: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  patientNumber: number // Auto-incrementing patient number
  name: string
  source?: string
  mobileNumber: string
  referenceId: string
  countryCode?: string
  age?: string
  email?: string
  stage?: string
  maritalStatus: string
  currentCondition?: string
  gender: string
  medicalHistory: string[]
  isDelete: boolean
  orgId: mongoose.Types.ObjectId
  assignDoctorId?: mongoose.Types.ObjectId
  aiSummary?: string
  // Registration
  registrationNumber?: string
  registrationDate?: Date
  // Discriminated nested object for new writes; plain string for legacy rows
  // written before the structured shape was introduced. `hospitalName` is
  // persisted only when type === 'DOCTOR'.
  referredBy?: string | {
    type?: 'DOCTOR' | 'ASHA_WORKER' | 'OTHER'
    name?: string
    phone?: string
    area?: string
    hospitalName?: string
  }
  treatmentType?: string
  // Wife extras
  bloodGroup?: string
  profession?: string
  aadharNumber?: string
  address?: string
  city?: string
  // Identity of the patient's opposite-sex partner. Distinct from `femalePartner` /
  // `malePartner` below, which are CLINICAL sub-docs.
  partner?: {
    name?: string
    age?: string
    bloodGroup?: string
    profession?: string
    phoneNumber?: string
    email?: string
    aadharNumber?: string
  }
  // Marriage & Infertility
  marriageDate?: Date
  yearsMarried?: number
  yearsTryingToConceive?: number
  infertilityType?: string
  // Female Partner
  femalePartner?: {
    menstrualHistory?: {
      lastMenstrualPeriod?: Date
      cycleDuration?: number
      cycleLength?: number
      cycleRegularity?: string
      menarcheAge?: number
      menstrualFlow?: string
      dysmenorrhea?: string
    }
    amhReport?: {
      amhValue?: number
      testDate?: Date
      afcRightOvary?: number
      afcLeftOvary?: number
      interpretation?: string
    }
    pregnancyHistory?: {
      gravida?: number
      para?: number
      abortion?: number
      living?: number
      ectopic?: number
      molar?: number
      details?: string
    }
    pastMedicalHistory?: string
    familyMedicalHistory?: string
    previousSurgeries?: string[]
    chronicConditions?: string[]
    generalExamination?: {
      heightCm?: number
      weightKg?: number
      bmi?: number
      bloodPressure?: string
      pulseBpm?: number
      temperatureF?: number
    }
    systematicExamination?: {
      cvs?: string
      rs?: string
      abdomen?: string
      pallor?: string
      icterus?: string
      edema?: string
      breast?: string
      thyroid?: string
    }
    currentMedications?: string[]
    allergies?: string[]
    lifestyleFactors?: {
      alcoholConsumption?: string
      smoking?: string
      dietPattern?: string
      exerciseRoutine?: string
      stressLevel?: string
      sleepQuality?: string
    }
    sexualHealthHistory?: {
      sexuallyActive?: string
      frequencyOfIntercourse?: string
      sexualDysfunction?: string
      painDuringIntercourse?: string
      contraceptionHistory?: string
    }
  }
  // Male Partner
  malePartner?: {
    pastMedicalHistory?: string
    familyMedicalHistory?: string
    previousSurgeries?: string[]
    chronicConditions?: string[]
    allergies?: string[]
    lifestyleFactors?: {
      alcoholConsumption?: string
      smoking?: string
      dietPattern?: string
      exerciseRoutine?: string
      occupationalHazards?: string
      stressLevel?: string
    }
    sexualHealthHistory?: {
      erectileDysfunction?: string
      ejaculatoryIssues?: string
      libidoLevel?: string
      sexualSatisfaction?: string
    }
    semenAnalysis?: {
      testDate?: Date
      volumeMl?: number
      countMillionPerMl?: number
      motilityPercent?: number
      normalMorphologyPercent?: number
      abstinenceDays?: number
      interpretation?: string
    }
    currentMedications?: string[]
  }
  // Registration Step (0=not started, 1=form1 done, 2=form2 done, 3=all complete)
  registrationStep?: number
  treatmentCategory?: string
  // Treatment Reference
  activeTreatmentPlanId?: mongoose.Types.ObjectId
  // SOP Fields
  patientType?: string
  activePatientTimelineId?: mongoose.Types.ObjectId
  section?: string
  pregnancyStatus?: string
  priorityFlag?: string
  previousLSCS?: boolean
  numberOfPreviousLSCS?: number
  conceptionMethod?: string
  edd?: Date
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Doctor ====================
export interface IMongoDoctor extends Document {
  _id: mongoose.Types.ObjectId
  doctorId: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  userId: mongoose.Types.ObjectId
  name: string
  specialization: string[]
  qualifications: string[]
  registrationNumber?: string
  experienceYears: number
  mobileNumber: string
  countryCode?: string
  orgId: mongoose.Types.ObjectId
  email: string
  consultationFee?: number
  languagesSpoken: string[]
  isActive: boolean
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Current Follow Up (embedded in Lead) ====================
export interface ICurrentFollowUp {
  followUpId?: mongoose.Types.ObjectId
  followUpDate?: Date
  status?: string // 'PENDING' | 'COMPLETED' | 'CANCELLED'
  assignToUserId?: mongoose.Types.ObjectId
  notes?: string
}

// ==================== Lead ====================
export interface IMongoLead extends Document {
  _id: mongoose.Types.ObjectId
  leadId: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  leadNumber: number // Auto-incrementing lead number
  orgId: mongoose.Types.ObjectId
  patientId?: mongoose.Types.ObjectId
  name: string
  referenceId?: string
  lastCallId?: string
  leadResourceId?: string
  aiSummary?: string
  others?: string
  description?: string
  mobileNumber?: string
  email?: string
  source?: string
  status: string
  assignUserId?: mongoose.Types.ObjectId
  notes?: string
  isDelete: boolean
  isBlock: boolean
  followUpDate?: Date
  followupCounts: number
  reminderCount: number
  unReadMessageCount: number
  requiredFollowup: boolean
  userSentimentSummary?: string
  age?: number
  gender?: string
  isValidName: boolean
  dob?: string
  language?: string
  malePartner?: Record<string, any>
  femalePartner?: Record<string, any>
  marriedSince?: string
  referral?: Record<string, any>
  sourceId?: string
  adId?: string // Ad ID from ad assignment (for UI filtering)
  centerName?: string
  routingPhoneNumber?: string
  sourceTags: string[]
  refersBy?: string
  campLocation?: string
  lastActivityAt?: Date
  currentFollowUp?: ICurrentFollowUp
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Lead Social ====================
export interface IMongoLeadSocial extends Document {
  _id: mongoose.Types.ObjectId
  id: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  leadId: mongoose.Types.ObjectId
  patientId?: mongoose.Types.ObjectId
  orgId: mongoose.Types.ObjectId
  whatsappId?: string
  instagramId?: string
  messengerId?: string
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Lead Activity ====================
export interface IMongoLeadActivity extends Document {
  _id: mongoose.Types.ObjectId
  leadId: mongoose.Types.ObjectId
  orgId: mongoose.Types.ObjectId
  apiSource?: string
  parentMethod?: string
  updatedFields?: Record<string, any>
  oldValues?: Record<string, any>
  newValues?: Record<string, any>
  createdBy?: mongoose.Types.ObjectId
  createdAt: Date
}

// ==================== Activity ====================
export interface IMongoActivity extends Document {
  _id: mongoose.Types.ObjectId
  activityId: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  activityType: string
  activityTime: Date
  title: string
  description?: string
  duration?: number
  result?: string
  leadId?: mongoose.Types.ObjectId
  taskId?: mongoose.Types.ObjectId
  doctorId?: mongoose.Types.ObjectId
  appointmentId?: mongoose.Types.ObjectId
  patientId?: mongoose.Types.ObjectId
  nextAction?: string
  source?: string
  orgId: mongoose.Types.ObjectId
  noteTags: string[]
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Appointment ====================
export interface IMongoAppointment extends Document {
  _id: mongoose.Types.ObjectId
  appointmentId: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  patientId?: mongoose.Types.ObjectId
  appointmentType?: string
  duration?: string
  orgId: mongoose.Types.ObjectId
  referenceId: string
  leadId?: mongoose.Types.ObjectId
  description?: string
  comment?: string
  source?: string
  doctorId?: mongoose.Types.ObjectId
  startDate: Date
  endDate: Date
  status: string
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  appointmentMode?: string
  meetingLink?: string
  createdAt: Date
  updatedAt: Date
}

// ==================== Task ====================
export interface IMongoTaskSubtask {
  subtaskId?: mongoose.Types.ObjectId
  title: string
  completed: boolean
  completedAt?: Date
}

export interface IMongoTask extends Document {
  _id: mongoose.Types.ObjectId
  taskId: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  taskNumber?: number
  title: string
  assignToUserId: mongoose.Types.ObjectId
  priority?: string
  category?: string
  description?: string
  patientId?: mongoose.Types.ObjectId
  leadId?: mongoose.Types.ObjectId
  dueDate: Date
  orgId: mongoose.Types.ObjectId
  status: string
  subtasks?: IMongoTaskSubtask[]
  tags?: string[]
  relatedModule?: string
  completedDate?: Date
  isDelete?: boolean
  // Timeline fields
  timelineId?: mongoose.Types.ObjectId
  sopTaskTemplateId?: mongoose.Types.ObjectId
  taskType?: string // Investigation | Counselling | Task | Medication | Procedure
  assignedRole?: string // DOCTOR | COORDINATOR | NURSE | LAB_TECH
  isSystemManaged?: boolean
  // Form fields
  formId?: string
  formConfig?: IFormConfig
  formData?: Record<string, any>
  formCompletedAt?: Date
  formCompletedBy?: mongoose.Types.ObjectId
  // Optional reviewing-doctor workflow. When set, completion auto-spawns a "Review Reports"
  // task assigned to this doctor; spawned task carries `parentTaskId` back to this one.
  reviewerDoctorId?: mongoose.Types.ObjectId
  parentTaskId?: mongoose.Types.ObjectId
  // When true, completing this task should notify the patient (channel wiring is TBD).
  informPatient?: boolean
  // Patient-portal visibility. `private` = staff only; `public` = surfaced to the patient.
  visibility?: 'public' | 'private'
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Patient History ====================
export interface IMongoPatientHistory extends Document {
  _id: mongoose.Types.ObjectId
  id: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  patientId: mongoose.Types.ObjectId
  doctorId?: mongoose.Types.ObjectId
  reportIds: mongoose.Types.ObjectId[]
  appointmentId?: mongoose.Types.ObjectId
  history?: Record<string, any>
  condition?: string
  orgId: mongoose.Types.ObjectId
  isDelete: boolean
  // Timeline fields for treatment workflow
  recordType?: string
  title?: string
  description?: string
  status?: string
  recordDate?: Date
  recordTime?: string
  assigneeRole?: string
  fileUrls?: string[]
  fileTypes?: string[]
  fileNames?: string[]
  treatmentPlanId?: mongoose.Types.ObjectId
  treatmentCycleId?: mongoose.Types.ObjectId
  workflowTaskId?: mongoose.Types.ObjectId
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Report ====================
export interface IMongoReport extends Document {
  _id: mongoose.Types.ObjectId
  reportId: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  reports?: Record<string, any>
  reportResult?: string
  patientId: mongoose.Types.ObjectId
  doctorId?: mongoose.Types.ObjectId
  fileUrl?: string
  reportType?: string
  fileType?: string
  description?: string
  orgId: mongoose.Types.ObjectId
  isDelete: boolean
  // Timeline fields
  timelineId?: mongoose.Types.ObjectId
  taskId?: mongoose.Types.ObjectId
  fileName?: string
  fileSize?: number
  reportDate?: Date
  status?: string // UPLOADED | REVIEWED | ARCHIVED
  reviewedBy?: mongoose.Types.ObjectId
  reviewDate?: Date
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Lab Test ====================
export interface IMongoLabTestResult {
  parameter: string
  value: string
  unit?: string
  normalRange?: string
  flag?: string // 'Normal' | 'High' | 'Low' | 'Critical'
}

export interface IMongoLabTest extends Document {
  _id: mongoose.Types.ObjectId
  labTestId: mongoose.Types.ObjectId
  testNumber: number
  patientId: mongoose.Types.ObjectId
  orgId: mongoose.Types.ObjectId
  testType: string
  category: string
  status: string
  orderedBy: mongoose.Types.ObjectId
  orderedDate: Date
  results: IMongoLabTestResult[]
  reviewedBy?: mongoose.Types.ObjectId
  reviewDate?: Date
  treatmentCycleId?: mongoose.Types.ObjectId
  notes?: string
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Call Activity ====================
export interface IMongoCallActivity extends Document {
  _id: mongoose.Types.ObjectId
  callActivityId: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  leadId?: mongoose.Types.ObjectId
  patientId?: mongoose.Types.ObjectId
  referenceId?: string
  sid?: string
  callId?: string
  callStatus?: string
  callSuccessful?: boolean
  disconnectionReason?: string
  callDuration?: number
  description?: string
  action?: string
  userSentiment?: string
  circle?: string
  aiSummery?: string
  recordingUrl?: string
  recordingS3Key?: string
  recordingS3Error?: string
  fromNumber?: string
  toNumber?: string
  direction: string
  orgId: mongoose.Types.ObjectId
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Social Contact ====================
export interface IMongoSocialContact extends Document {
  _id: mongoose.Types.ObjectId
  contactId: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  socialId: string
  name?: string
  mobileNumber?: string
  emailId?: string
  socialType: string
  lastSeen?: Date
  language?: string
  orgId: mongoose.Types.ObjectId
  phoneNumberId?: string
  isBlocked: boolean
  createdAt: Date
  updatedAt: Date
}

// ==================== Social Message ====================
export interface IMongoSocialMessage extends Document {
  _id: mongoose.Types.ObjectId
  id: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  contactId: mongoose.Types.ObjectId
  messageId: mongoose.Types.ObjectId // Same as _id, dual-ID pattern
  direction: string
  socialType: string
  buttons?: string[]
  orgId: mongoose.Types.ObjectId
  type?: string
  body?: string
  caption?: string
  bucketKey?: string
  mimeType?: string
  fileId?: string
  timestamp: Date
  userType?: string
  filename?: string
  publicUrl?: string
  trackingId?: string
  whatsappMessageId?: string
  messageStatus: string
  errorMessage?: string
  createdBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Chat History ====================
export interface IMongoChatHistory extends Document {
  _id: mongoose.Types.ObjectId
  id: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  userId: mongoose.Types.ObjectId
  message: string
  role: string
  createdAt: Date
  updatedAt: Date
}

// ==================== Copilot Session ====================
export interface IMongoCopilotSession extends Document {
  _id: mongoose.Types.ObjectId
  sessionId: mongoose.Types.ObjectId // Same as _id
  userId: mongoose.Types.ObjectId
  orgId: mongoose.Types.ObjectId
  isActive: boolean
  conversationSummary: string
  lastActiveAt: Date
  expiresAt: Date
  createdAt: Date
  updatedAt: Date
}

// ==================== Copilot Conversation ====================
export interface IMongoCopilotConversation extends Document {
  _id: mongoose.Types.ObjectId
  id: mongoose.Types.ObjectId // Same as _id
  sessionId: mongoose.Types.ObjectId
  userId: mongoose.Types.ObjectId
  role: 'user' | 'assistant'
  message: string
  metadata?: Record<string, any>
  createdAt: Date
  updatedAt: Date
}

// ==================== Address ====================
export interface IMongoAddress extends Document {
  _id: mongoose.Types.ObjectId
  id: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  area?: string
  address?: string
  city?: string
  location?: Record<string, any>
  state?: string
  country?: string
  pinCode?: string
  orgId: mongoose.Types.ObjectId
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Token ====================
export interface IMongoToken extends Document {
  _id: mongoose.Types.ObjectId
  id: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  verificationKey: string
  verifyCode: string
  otpExpires: Date
  metaData?: Record<string, any>
  createdAt: Date
  updatedAt: Date
}

// ==================== Password ====================
export interface IMongoPassword extends Document {
  _id: mongoose.Types.ObjectId
  id: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  userId: mongoose.Types.ObjectId
  password: string
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Client Key ====================
export interface IMongoClientKey extends Document {
  _id: mongoose.Types.ObjectId
  id: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  orgId: mongoose.Types.ObjectId
  botName: string
  userId: mongoose.Types.ObjectId
  clientSecret: string
  clientKey: string
  isActive: boolean
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== S3 Temp Key ====================
export interface IMongoS3TempKey extends Document {
  _id: mongoose.Types.ObjectId
  id: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  s3Key: string
  s3PublicUrl?: string
  s3Bucket?: string
  metaData?: Record<string, any>
  expiresAt?: Date
  isDelete: boolean
  orgId: mongoose.Types.ObjectId
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Phone Number Info ====================
export interface IPhoneNumberInfo {
  phoneNumber: string
  location: string
  isEnabled?: boolean
}

// ==================== Organization Configuration ====================
export interface IMongoOrganizationConfiguration extends Document {
  _id: mongoose.Types.ObjectId
  configId: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  orgId: mongoose.Types.ObjectId
  workingHours?: Record<string, any>
  logoUrl?: string
  metaAttributes?: Record<string, any>
  welcomeMessage?: Record<string, any>
  organizationAddress?: Record<string, any>
  appointmentInformation?: Record<string, any>
  whatsappTemplate?: Record<string, any>
  phoneNumbersId?: string[]
  phoneNumberInformation?: IPhoneNumberInfo[]
  testimonialMessage?: Record<string, any>
  exotelConfiguration?: IExotelConfiguration
  geminiAIConfiguration?: IGeminiAIConfiguration
  isDeleteAllowed: boolean
  isActive: boolean
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Exotel Configuration ====================
export interface IExotelConfiguration {
  customerId?: string
  customerSecret?: string
  appId?: string
  appSecret?: string
  accountSid?: string
  apiKey?: string
  apiToken?: string
  virtualNumber?: string
  domain?: string
  integrationsBaseUrl?: string
  subdomain?: string
  webhookToken?: string
  isEnabled: boolean
  recordingStoreInS3?: boolean
}

// ==================== Gemini AI Configuration ====================
export interface IGeminiAIConfiguration {
  apiKey?: string
  baseUrl?: string
}

// ==================== Cryogenic Storage Configuration ====================
// Per-org physical layout of cryo tanks. Mirrors ICryoStorage in @anantai/common —
// kept local because this typings file is intentionally standalone (see also
// IMongoOrganizationMasterData below, which omits a few common fields).
export interface ICryoGoblet {
  gobletId: string
  label?: string
  vizoColours?: string[]
  strawPositions?: string[]
}

export interface ICryoCanister {
  canisterId: string
  label?: string
  goblets?: ICryoGoblet[]
}

export interface ICryoTank {
  tankId: string
  label?: string
  canisters?: ICryoCanister[]
}

export interface ICryoStorage {
  tanks?: ICryoTank[]
}

// ==================== Organization Master Data ====================
export interface IMongoOrganizationMasterData extends Document {
  _id: mongoose.Types.ObjectId
  id: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  orgId: mongoose.Types.ObjectId
  logoUrl?: string
  sideMenuItems?: string[]
  menuItemsConfig?: Array<{
    id: string
    label: string
    icon: string
    roles: string[]
    order: number
    enabled: boolean
    section?: string
  }>
  sidebarSections?: Array<{
    key: string
    label: string
    icon?: string
    order: number
    enabled?: boolean
    defaultCollapsed?: boolean
  }>
  roleUiConfig?: Array<{
    role: string
    label: string
    colorClass: string
    borderColorClass: string
    iconName: string
  }>
  activityType?: Array<{ id: string; title: string }>
  leadSource?: Array<{ id: string; title: string }>
  leadStatus?: Array<{ id: string; title: string }>
  appointmentType?: Array<{ id: string; title: string }>
  appointmentMode?: Array<{ id: string; title: string }>
  documentType?: Array<{ id: string; title: string }>
  sopEnabled?: boolean
  sopTreatmentTypes?: Array<{ id: string; title: string }>
  sopTaskCategories?: Array<{ id: string; title: string }>
  organizationForms?: IOrganizationForm[]
  defaultPatientTasks?: IDefaultPatientTask[]
  treatmentPrerequisiteConfig?: ITreatmentPrerequisiteConfig[]
  cryoStorage?: ICryoStorage
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Role ====================
export interface IMongoRole extends Document {
  _id: mongoose.Types.ObjectId
  roleId: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  roleKey: string
  name: string
  description?: string
  isActive: boolean
  isDelete: boolean
  createdAt: Date
  updatedAt: Date
}

// ==================== Permission ====================
export interface IMongoPermission extends Document {
  _id: mongoose.Types.ObjectId
  permissionId: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  code: string
  name: string
  category: string
  description?: string
  isActive: boolean
  isDelete: boolean
  createdAt: Date
  updatedAt: Date
}

// ==================== Role Permission ====================
export interface IMongoRolePermission extends Document {
  _id: mongoose.Types.ObjectId
  rolePermissionId: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  roleId: mongoose.Types.ObjectId
  permissionIds: mongoose.Types.ObjectId[]
  orgId: mongoose.Types.ObjectId
  isActive: boolean
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== User Permission ====================
export interface IMongoUserPermission extends Document {
  _id: mongoose.Types.ObjectId
  userPermissionId: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  userId: mongoose.Types.ObjectId
  permissionIds: mongoose.Types.ObjectId[]
  orgId: mongoose.Types.ObjectId
  isActive: boolean
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Whatsapp API Response ====================
export interface IMongoWhatsappApiResponse extends Document {
  _id: mongoose.Types.ObjectId
  id: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  messageId?: mongoose.Types.ObjectId // References SocialMessage._id
  trackingId: string
  eventName?: string
  status?: string
  body?: string
  response?: Record<string, any>
  orgId: mongoose.Types.ObjectId
  mobileNumber?: string
  createdAt: Date
  updatedAt: Date
}

// ==================== Meta Webhook Payload ====================
export interface IMongoMetaWebhookPayload extends Document {
  _id: mongoose.Types.ObjectId
  id: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  orgId?: mongoose.Types.ObjectId
  webhookType?: string
  objectType?: string
  messageType?: string
  payload: Record<string, any>
  processedStatus?: string
  errorMessage?: string
  createdAt: Date
  updatedAt: Date
}

// ==================== AI Error ====================
export interface IMongoAIError extends Document {
  _id: mongoose.Types.ObjectId
  id: mongoose.Types.ObjectId // Same as _id, for SQL naming compatibility
  trackingId: string
  agentUrl: string
  requestBody: Record<string, any>
  responseBody?: Record<string, any>
  errorMessage?: string
  orgId: mongoose.Types.ObjectId
  socialId?: string
  isResolved: boolean
  createdAt: Date
  updatedAt: Date
}

// ==================== Treatment Type ====================
export interface IMongoTreatmentTypeStage {
  stageNumber: number
  name: string
  description?: string
}

export interface IMongoTreatmentType extends Document {
  _id: mongoose.Types.ObjectId
  treatmentTypeId: mongoose.Types.ObjectId
  name: string
  code: string
  description?: string
  stages: IMongoTreatmentTypeStage[]
  maxCycles?: number
  orgId: mongoose.Types.ObjectId
  isActive: boolean
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Timeline Event ====================
export interface IMongoTimelineEvent extends Document {
  _id: mongoose.Types.ObjectId
  timelineEventId: mongoose.Types.ObjectId
  cycleId?: mongoose.Types.ObjectId
  treatmentPlanId: mongoose.Types.ObjectId
  orgId: mongoose.Types.ObjectId
  stageKey: string
  title: string
  order: number
  status: string
  // SOP Fields
  patientTimelineId?: mongoose.Types.ObjectId
  patientId?: mongoose.Types.ObjectId
  description?: string
  phaseKey?: string
  weekRange?: { from: number; to: number }
  triggerCondition?: string
  conditionKey?: string
  conditionMet?: boolean
  scheduledDate?: Date
  completedDate?: Date
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// IMongoTimelineTask removed — `timeline_tasks` consolidated into `tasks`. Use IMongoTask
// with `timelineId` (timeline_event ref) + `patientTimelineId`.

// IMongoTimelineSubtask removed — `timeline_subtasks` consolidated into the embedded
// IMongoTaskSubtask array on Task (see IMongoTask.subtasks).

// ==================== SOP Treatment Type ====================
export interface IMongoSOPTreatmentType extends Document {
  _id: mongoose.Types.ObjectId
  sopTreatmentTypeId: mongoose.Types.ObjectId
  treatmentType: string
  name: string
  description?: string
  status: string // ACTIVE | DRAFT | ARCHIVED
  version: number
  icon?: string
  color?: string
  orgId: mongoose.Types.ObjectId
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== SOP Event ====================
export interface IMongoSOPEvent extends Document {
  _id: mongoose.Types.ObjectId
  sopEventId: mongoose.Types.ObjectId
  sopTreatmentTypeId: mongoose.Types.ObjectId
  title: string
  description?: string
  order: number
  timeUnit: string // week | day
  week?: number
  day?: number
  weekRange?: { from: number; to: number }
  triggerCondition?: string // AUTO | CONDITIONAL | MANUAL
  conditionKey?: string
  orgId: mongoose.Types.ObjectId
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Form Config (shared) ====================
export interface IFormFieldOption {
  label: string
  value: string
}

export interface IFormFieldValidation {
  min?: number
  max?: number
  minLength?: number
  maxLength?: number
  pattern?: string
  customMessage?: string
  /** Date constraint expressions; mirrors common typings. */
  minDate?: string
  maxDate?: string
}

export interface IFormFieldDependsOn {
  field: string
  value: any
}

export interface IFormField {
  name: string
  label: string
  type: 'text' | 'number' | 'date' | 'select' | 'textarea' | 'checkbox' | 'radio' | 'email' | 'phone' | 'aadhaar'
  required?: boolean
  placeholder?: string
  defaultValue?: any
  options?: IFormFieldOption[]
  validation?: IFormFieldValidation
  /** Opaque, stable id for this field. Minted once at field-create time and
   *  never regenerated when `name`/`label` is renamed. Form responses are stored
   *  by `fieldKey` in the `form_responses` collection so renames don't orphan
   *  history and the underlying Patient schema is never exposed to the form
   *  builder UI. Format: "fk_<10 base36 chars>". */
  fieldKey?: string
  displayOrder?: number
  section?: string
  colSpan?: number
  dependsOn?: IFormFieldDependsOn
}

export interface IFormDisplayTarget {
  moduleKey: string
  sectionKey?: string
  layout?: 'card' | 'table'
  displayOrder?: number
  showLabel?: boolean
}

export interface IFormConfig {
  enabled: boolean
  formTitle?: string
  formSubtitle?: string
  fields: IFormField[]
}

export interface IOrganizationForm {
  id: string
  name: string
  description?: string
  category?: string
  formTitle?: string
  formSubtitle?: string
  fields: IFormField[]
  isActive?: boolean
  displayTargets?: IFormDisplayTarget[]
  allowDuplicates?: boolean
  /** ANY/undefined → all patients. MALE/FEMALE → only the matching patient gender. */
  applicableGender?: 'ANY' | 'MALE' | 'FEMALE'
}

export interface IDefaultPatientTask {
  id: string
  title: string
  description?: string
  category?: string
  /** Legacy single role. Kept for backward-compat — write the first entry of `assignedRoles`
   *  here so older readers (and the runtime patient-create flow) keep working unchanged.
   *  New callers should prefer `assignedRoles`. */
  assignedRole?: string
  /** New: a task may be claimable by users with any of these roles (union). At least one
   *  entry expected when the super-admin saves; older docs may still have only `assignedRole`. */
  assignedRoles?: string[]
  /** Optional pre-assignment — preselected at patient-create but always editable. */
  defaultAssignToUserId?: string
  /** Optional reviewing doctor — userId. When set, the seeded task instance gets this
   *  field copied through; on completion the task service spawns a "Review Reports" task
   *  assigned to this doctor. */
  reviewerDoctorId?: string
  priority?: string
  isActive?: boolean
  formId?: string
  formConfig?: IFormConfig
}

export interface IPrerequisiteTask {
  id: string
  title: string
  subtitle?: string
  description?: string
  category?: string
  assignedRole?: string
  order?: number
  formConfig?: IFormConfig
  /** Optional reviewing doctor — userId. Same semantics as IDefaultPatientTask.reviewerDoctorId. */
  reviewerDoctorId?: string
}

export interface ITreatmentPrerequisiteConfig {
  treatmentType: string
  enabled: boolean
  description?: string
  estimatedTime?: string
  prerequisiteTasks: IPrerequisiteTask[]
}

// ==================== SOP Task Template ====================
export interface IMongoSOPTaskTemplate extends Document {
  _id: mongoose.Types.ObjectId
  sopTaskTemplateId: mongoose.Types.ObjectId
  sopEventId: mongoose.Types.ObjectId
  title: string
  description?: string
  category: string // Investigation | Counselling | Task | Medication | Procedure
  assignedRole?: string
  order: number
  metadata?: Record<string, any>
  formConfig?: IFormConfig
  formId?: string
  // Per-task override of the parent event's moduleSectionKeys. `undefined` = inherit from event;
  // when set, this wins at SOP-run time so an outlier task can land in a different tab.
  moduleSectionKeys?: { moduleKey: string; sectionKey: string }[]
  // Seed value copied onto generated Task.informPatient at SOP-run time.
  informPatient?: boolean
  // Seed value copied onto generated Task.visibility at SOP-run time.
  visibility?: 'public' | 'private'
  orgId: mongoose.Types.ObjectId
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Patient Timeline ====================
export interface IMongoPatientTimeline extends Document {
  _id: mongoose.Types.ObjectId
  patientTimelineId: mongoose.Types.ObjectId
  patientId: mongoose.Types.ObjectId
  treatmentPlanId?: mongoose.Types.ObjectId
  orgId: mongoose.Types.ObjectId
  sopTreatmentTypeId?: mongoose.Types.ObjectId
  status: string
  progressPercent: number
  currentPhaseKey?: string
  metadata?: Record<string, any>
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Timeline ====================
export interface IMongoTimeline extends Document {
  _id: mongoose.Types.ObjectId
  timelineId: mongoose.Types.ObjectId // Same as _id
  patientId: mongoose.Types.ObjectId
  title: string
  description?: string
  order: number
  status: string // PENDING | IN_PROGRESS | COMPLETED | CANCELLED | SKIPPED
  // Discriminator for the entry kind; 'CONSULTATION' carries the Dr Consultation
  // composer payload in the `consultation` subdoc.
  type?: string // 'SOP' | 'MANUAL' | 'CONSULTATION'
  source?: string // AUTO | SOP | MANUAL
  doctorNotes?: string
  phaseKey?: string
  weekRange?: { from: number; to: number }
  triggerCondition?: string // AUTO | CONDITIONAL | MANUAL
  conditionKey?: string
  conditionMet?: boolean
  scheduledDate?: Date
  completedDate?: Date
  consultation?: {
    doctorId?: mongoose.Types.ObjectId
    doctorName?: string
    isDraft?: boolean
    doneAt?: Date
    timezone?: string
    // Legacy v1 fields read by the lazy migration in getConsultationComments.
    note?: string
    visibility?: 'PUBLIC' | 'PRIVATE'
    mentions?: { userId: string; display: string }[]
    aiExtractions?: any
    extractedAt?: Date
    committedAt?: Date
    lastAutosaveAt?: Date
  }
  createdTaskIds?: mongoose.Types.ObjectId[]
  createdAppointmentIds?: mongoose.Types.ObjectId[]
  createdMedicineIds?: mongoose.Types.ObjectId[]
  orgId: mongoose.Types.ObjectId
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Medicine ====================
export interface IMongoMedicine extends Document {
  _id: mongoose.Types.ObjectId
  medicineId: mongoose.Types.ObjectId // Same as _id
  timelineId?: mongoose.Types.ObjectId
  taskId?: mongoose.Types.ObjectId
  patientId: mongoose.Types.ObjectId
  medicineName: string
  dosage: string
  frequency: string
  medicineTime?: string[]
  durationValue?: number
  durationUnit?: string
  route?: string // ORAL | INJECTABLE | VAGINAL | SUBCUTANEOUS
  specialInstructions?: string
  status: string // ACTIVE | COMPLETED | DISCONTINUED
  startDate?: Date
  endDate?: Date
  prescribedBy?: mongoose.Types.ObjectId
  orgId: mongoose.Types.ObjectId
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Comment ====================
export interface IMongoComment extends Document {
  _id: mongoose.Types.ObjectId
  commentId: mongoose.Types.ObjectId // Same as _id
  timelineId?: mongoose.Types.ObjectId
  taskId?: mongoose.Types.ObjectId
  reportId?: mongoose.Types.ObjectId
  patientId: mongoose.Types.ObjectId
  comment: string
  commentBy: mongoose.Types.ObjectId // userId
  commentByRole?: string // DOCTOR | COORDINATOR | NURSE
  parentCommentId?: mongoose.Types.ObjectId // for reply threads
  // Dr Consultation v2 fields:
  type?: 'CONSULTATION' | 'GENERAL' | string
  visibility?: 'PUBLIC' | 'PRIVATE'
  mentions?: { userId: string; display: string }[]
  aiExtractedTaskIds?: mongoose.Types.ObjectId[]
  orgId: mongoose.Types.ObjectId
  isDelete: boolean
  createdAt: Date
  updatedAt: Date
}

// ==================== Ad Assignment ====================
export interface IMongoAdAssignment extends Document {
  _id: mongoose.Types.ObjectId
  adAssignmentId: mongoose.Types.ObjectId // Same as _id
  orgId: mongoose.Types.ObjectId
  adId: string // source_id from referral (the Ad ID)
  adName?: string
  platform?: string // e.g. instagram, facebook, google
  description?: string
  assignToUserId: mongoose.Types.ObjectId // staff member to auto-assign leads
  isActive: boolean
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Webhook Routing (standalone, no orgId) ====================
export interface IMongoWebhookRouting extends Document {
  _id: mongoose.Types.ObjectId
  webhookRoutingId: mongoose.Types.ObjectId
  mobileNumber: string
  appSecret: string
  routingUrl: string
  description?: string
  isActive: boolean
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Phone Routing ====================
export interface IMongoPhoneRouting extends Document {
  _id: mongoose.Types.ObjectId
  phoneRoutingId: mongoose.Types.ObjectId // Same as _id
  orgId: mongoose.Types.ObjectId
  phoneNumber: string
  centerName: string
  description?: string
  assignToUserId: mongoose.Types.ObjectId
  isActive: boolean
  isDelete: boolean
  createdBy?: mongoose.Types.ObjectId
  updatedBy?: mongoose.Types.ObjectId
  createdAt: Date
  updatedAt: Date
}

// ==================== Type Aliases for backward compatibility ====================
// These aliases map the new MongoDB interface names to the original names used in model files
export type IUser = IMongoUser
export type IUsersSession = IMongoUsersSession
export type IOrganization = IMongoOrganization
export type IPatient = IMongoPatient
export type IDoctor = IMongoDoctor
export type ILead = IMongoLead
export type ILeadSocial = IMongoLeadSocial
export type ILeadActivity = IMongoLeadActivity
export type IActivity = IMongoActivity
export type IAppointment = IMongoAppointment
export type ITask = IMongoTask
export type IPatientHistory = IMongoPatientHistory
export type IReport = IMongoReport
export type ICallActivity = IMongoCallActivity
export type ISocialContact = IMongoSocialContact
export type ISocialMessage = IMongoSocialMessage
export type IChatHistory = IMongoChatHistory
export type IAddress = IMongoAddress
export type IToken = IMongoToken
export type IPassword = IMongoPassword
export type IClientKey = IMongoClientKey
export type IS3TempKey = IMongoS3TempKey
export type IOrganizationConfiguration = IMongoOrganizationConfiguration
export type IOrganizationMasterData = IMongoOrganizationMasterData
export type IRole = IMongoRole
export type IPermission = IMongoPermission
export type IRolePermission = IMongoRolePermission
export type IUserPermission = IMongoUserPermission
export type IWhatsappApiResponse = IMongoWhatsappApiResponse
export type IMetaWebhookPayload = IMongoMetaWebhookPayload
export type IAIError = IMongoAIError
export type ILabTest = IMongoLabTest
export type ITreatmentType = IMongoTreatmentType
export type ITimelineEvent = IMongoTimelineEvent
// ITimelineTask removed — see note above; consumers use ITask (= IMongoTask).
// ITimelineSubtask removed — consumers use IMongoTaskSubtask (embedded on Task).
export type IAdAssignment = IMongoAdAssignment
export type IPhoneRouting = IMongoPhoneRouting
export type IWebhookRouting = IMongoWebhookRouting
export type ICopilotSession = IMongoCopilotSession
export type ICopilotConversation = IMongoCopilotConversation
export type ISOPTreatmentType = IMongoSOPTreatmentType
export type ISOPEvent = IMongoSOPEvent
export type ISOPTaskTemplate = IMongoSOPTaskTemplate
export type IPatientTimeline = IMongoPatientTimeline
export type ITimeline = IMongoTimeline
export type IMedicine = IMongoMedicine
export type IComment = IMongoComment
