import { isNil, badRequest } from '../utils'
import { LoggerProvider } from '../provider/logger.provider'
import {
  MongoSOPTreatmentTypeRepository,
  MongoSOPEventRepository,
  MongoSOPTaskTemplateRepository,
  MongoPatientTimelineRepository,
  MongoTimelineEventRepository,
  MongoTaskRepository,
  toObjectId,
} from '@anantai/common'

const loggerProvider = LoggerProvider.Instance

export class SOPTimelineService {
  private static instance: SOPTimelineService
  private readonly treatmentTypeRepo: MongoSOPTreatmentTypeRepository
  private readonly eventRepo: MongoSOPEventRepository
  private readonly taskTemplateRepo: MongoSOPTaskTemplateRepository
  private readonly patientTimelineRepo: MongoPatientTimelineRepository
  private readonly timelineEventRepo: MongoTimelineEventRepository
  // After consolidating timeline_tasks → tasks (single collection), all SOP-generated rows
  // are written via the canonical MongoTaskRepository so they live alongside hospital-staff tasks.
  private readonly taskRepo: MongoTaskRepository

  constructor() {
    this.treatmentTypeRepo = new MongoSOPTreatmentTypeRepository()
    this.eventRepo = new MongoSOPEventRepository()
    this.taskTemplateRepo = new MongoSOPTaskTemplateRepository()
    this.patientTimelineRepo = new MongoPatientTimelineRepository()
    this.timelineEventRepo = new MongoTimelineEventRepository()
    this.taskRepo = new MongoTaskRepository()
  }

  public static get Instance(): SOPTimelineService {
    if (isNil(this.instance)) this.instance = new this()
    return this.instance
  }

  /**
   * Generate a full patient timeline from an SOP template.
   * Creates: patient_timeline + timeline_events + timeline_tasks
   *
   * @param params.sopTreatmentTypeId - The SOP template to use
   * @param params.patientId - The patient
   * @param params.orgId - The organization
   * @param params.startDate - When the timeline starts (e.g., LMP date for pregnancy, cycle start for IUI/IVF)
   * @param params.metadata - Context: { pregnancyId?, iuiCycleId?, ivfCycleId?, ... }
   * @param params.userId - Who is creating this
   * @returns The created patient timeline with events and tasks
   */
  async generateTimeline(params: {
    sopTreatmentTypeId: string
    patientId: string
    orgId: string
    startDate: Date
    metadata: Record<string, any>
    userId: string
    // 'TREATMENT' (default) or 'IPD'. Stamped on the patient_timeline doc so the
    // discharge / treatment-complete gates can find the right active run.
    // When omitted, derived from the source SOP's `category` field.
    treatmentCategory?: 'TREATMENT' | 'IPD'
  }): Promise<any> {
    const { sopTreatmentTypeId, patientId, orgId, startDate, metadata, userId } = params

    loggerProvider.logger.info('generateTimeline_Start', {
      sopTreatmentTypeId,
      patientId,
      orgId,
      startDate,
    })

    // 1. Fetch the SOP treatment type and verify it exists and is active
    const treatmentType = await this.treatmentTypeRepo.findOne({
      _id: toObjectId(sopTreatmentTypeId),
      orgId: toObjectId(orgId),
      isDelete: false,
    })
    if (!treatmentType) {
      throw badRequest('SOP treatment type not found')
    }

    // Caller may force a category; otherwise inherit from the SOP doc. Falls back
    // to 'TREATMENT' for legacy SOPs created before the category field shipped.
    const treatmentCategory: 'TREATMENT' | 'IPD' =
      params.treatmentCategory ?? ((treatmentType as any).category === 'IPD' ? 'IPD' : 'TREATMENT')

    // 2. Fetch all SOP events for this treatment type, ordered
    const sopEvents = await this.eventRepo.find(
      {
        sopTreatmentTypeId: toObjectId(sopTreatmentTypeId),
        orgId: toObjectId(orgId),
        isDelete: false,
      },
      { sort: { order: 1 } }
    )

    if (!sopEvents || sopEvents.length === 0) {
      throw badRequest('SOP has no events defined. Please add events before generating a timeline.')
    }

    // 3. Create the patient_timeline record
    const patientTimeline = await this.patientTimelineRepo.savePatientTimeline({
      patientId: toObjectId(patientId),
      orgId: toObjectId(orgId),
      sopTreatmentTypeId: toObjectId(sopTreatmentTypeId),
      treatmentCategory,
      status: 'ACTIVE',
      progressPercent: 0,
      currentPhaseKey: this.toStageKey((sopEvents[0] as any).title),
      metadata: {
        ...metadata,
        startDate,
        treatmentType: (treatmentType as any).treatmentType,
        treatmentTypeName: (treatmentType as any).name,
      },
      createdBy: toObjectId(userId),
      updatedBy: toObjectId(userId),
    } as any)

    const patientTimelineId = (patientTimeline as any)._id

    loggerProvider.logger.info('generateTimeline_TimelineCreated', {
      patientTimelineId,
    })

    // Resolve once: tasks reference forms by opaque `formId` on the template,
    // but TaskDetailSheet renders off `formConfig` (title + fields). Look the
    // form up in org master data and inline it on every generated task so the
    // form shows in the UI without an extra round-trip.
    const { OrganizationMasterDataService } = require('./organizationMasterData.service')
    const orgMasterData = await OrganizationMasterDataService.Instance.get(orgId)
    const orgForms: any[] = orgMasterData?.organizationForms || []
    const resolveFormConfig = (formId?: string | null): any => {
      if (!formId) return null
      const f = orgForms.find((of: any) => of.id === formId && of.isActive !== false)
      if (!f) return null
      return {
        enabled: true,
        formTitle: f.formTitle || f.name || '',
        formSubtitle: f.formSubtitle || f.description || '',
        fields: f.fields || [],
      }
    }

    // 4. For each SOP event, create a timeline_event and its tasks
    const createdEvents: any[] = []

    for (let i = 0; i < sopEvents.length; i++) {
      const sopEvent = sopEvents[i] as any

      // Calculate scheduledDate based on startDate + event timing
      const scheduledDate = this.calculateScheduledDate(startDate, sopEvent)

      // Derive stageKey from the event title
      const stageKey = this.toStageKey(sopEvent.title)

      // First event starts IN_PROGRESS, rest are PENDING
      const eventStatus = i === 0 ? 'IN_PROGRESS' : 'PENDING'

      const timelineEvent = await this.timelineEventRepo.saveTimelineEvent({
        patientTimelineId: toObjectId(patientTimelineId),
        patientId: toObjectId(patientId),
        treatmentPlanId: toObjectId(patientTimelineId), // link to patient timeline
        orgId: toObjectId(orgId),
        stageKey,
        title: sopEvent.title,
        description: sopEvent.description || undefined,
        order: sopEvent.order,
        status: eventStatus,
        phaseKey: stageKey,
        weekRange: sopEvent.weekRange || undefined,
        triggerCondition: sopEvent.triggerCondition || undefined,
        conditionKey: sopEvent.conditionKey || undefined,
        scheduledDate,
        createdBy: toObjectId(userId),
        updatedBy: toObjectId(userId),
      })

      const timelineEventId = (timelineEvent as any)._id

      // 5. Fetch task templates for this SOP event
      const sopTaskTemplates = await this.taskTemplateRepo.find(
        {
          sopEventId: sopEvent._id,
          orgId: toObjectId(orgId),
          isDelete: false,
        },
        { sort: { order: 1 } }
      )

      const createdTasks: any[] = []

      for (const taskTemplate of sopTaskTemplates) {
        const tt = taskTemplate as any

        // Field translations from the old timeline_task shape:
        //   eventId           → timelineId         (timeline_event reference)
        //   timelineTaskId    → taskId / _id       (handled by Task pre-save hook)
        // taskType / category remain on Task.category as well so the Task list filter still works.
        const createdTask = await this.taskRepo.saveTask({
          timelineId: toObjectId(timelineEventId),
          patientTimelineId: toObjectId(patientTimelineId),
          patientId: toObjectId(patientId),
          orgId: toObjectId(orgId),
          title: tt.title,
          description: tt.description || undefined,
          category: tt.category || undefined,
          taskType: tt.category || undefined,
          assignedRole: tt.assignedRole || 'DOCTOR',
          // Required ref by the Task schema. SOP-generated tasks aren't initially assigned to a
          // specific user, so we point at the creating user (system / clinician). Frontend reassigns later.
          assignToUserId: toObjectId(userId),
          isSystemManaged: true,
          formId: tt.formId || null,
          // Inline template's formConfig wins (admin overrode it); otherwise
          // resolve from the org-published form by id. Keeps TaskDetailSheet
          // rendering off `formConfig` without per-open lookups.
          formConfig: tt.formConfig || resolveFormConfig(tt.formId),
          dueDate: scheduledDate,
          status: 'PENDING',
          // Inherit module-registry routing from the parent SOP event so per-stage tab filters work
          // for these tasks too (same as patientTimeline.service.ts does).
          moduleSectionKeys: Array.isArray(tt.metadata?.moduleSectionKeys) ? tt.metadata.moduleSectionKeys : undefined,
          // Seed patient-portal visibility from the template; fall back to `private`.
          visibility: tt.visibility === 'public' ? 'public' : 'private',
          createdBy: toObjectId(userId),
          updatedBy: toObjectId(userId),
        } as any)

        createdTasks.push(createdTask)
      }

      createdEvents.push({
        ...timelineEvent,
        tasks: createdTasks,
      })
    }

    loggerProvider.logger.info('generateTimeline_Success', {
      patientTimelineId,
      eventCount: createdEvents.length,
      taskCount: createdEvents.reduce((sum: number, e: any) => sum + (e.tasks?.length || 0), 0),
    })

    return {
      ...patientTimeline,
      events: createdEvents,
    }
  }

  /**
   * Calculate the scheduled date for a timeline event based on the SOP event timing.
   *
   * - If event has `weekRange.from`: startDate + (weekRange.from * 7) days
   * - If event has `week` field: startDate + (week * 7) days
   * - If event has `day` field: startDate + day days
   * - Fallback: startDate (order * 7 days as rough default)
   */
  private calculateScheduledDate(startDate: Date, sopEvent: any): Date {
    const base = new Date(startDate)
    let daysToAdd = 0

    if (sopEvent.weekRange && sopEvent.weekRange.from != null) {
      daysToAdd = sopEvent.weekRange.from * 7
    } else if (sopEvent.week != null) {
      daysToAdd = sopEvent.week * 7
    } else if (sopEvent.day != null) {
      daysToAdd = sopEvent.day
    } else {
      // Fallback: spread events by order (each order = 1 week apart)
      daysToAdd = (sopEvent.order || 1) * 7
    }

    base.setDate(base.getDate() + daysToAdd)
    return base
  }

  /**
   * Convert a human-readable title into a UPPER_SNAKE_CASE stage key.
   * e.g., "First Obstetric Visit" -> "FIRST_OBSTETRIC_VISIT"
   */
  private toStageKey(title: string): string {
    return title
      .replace(/[^a-zA-Z0-9\s]/g, '')
      .trim()
      .replace(/\s+/g, '_')
      .toUpperCase()
  }
}
