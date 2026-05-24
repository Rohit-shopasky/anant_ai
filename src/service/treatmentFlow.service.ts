import { isNil, notFoundData, badRequest, assertNoActiveTreatment, assertAllTasksTerminal, assertAllTasksTerminalForInstance, assertSopNotAlreadyActive, assertNoActiveIpdForInstance } from '../utils'
import { toObjectId, Patient, Timeline, Task, TaskStatus, MongoSOPTreatmentTypeRepository, MongoSOPEventRepository, MongoSOPTaskTemplateRepository } from '@anantai/common'
import mongoose from 'mongoose'
import { LoggerProvider } from '../provider/logger.provider'
import { UserProfile } from '../typings'
import { ITreatmentPrerequisiteConfig, IPrerequisiteTask } from '../typings/mongoModel'
import { TreatmentStartDto, PrerequisiteSubmissionDto } from '../dto'
import { FormValidationService } from './formValidation.service'
import { FormResponseService } from './formResponse.service'
import { OrganizationMasterDataService } from './organizationMasterData.service'
import { PatientTimelineService } from './patientTimeline.service'
import { TasksService } from './task.service'

const loggerProvider = LoggerProvider.Instance

export class TreatmentFlowService {
  private static instance: TreatmentFlowService
  private formValidationService = FormValidationService.Instance
  private orgMasterDataService = OrganizationMasterDataService.Instance
  private sopTreatmentTypeRepo = new MongoSOPTreatmentTypeRepository()
  private sopEventRepo = new MongoSOPEventRepository()
  private sopTaskTemplateRepo = new MongoSOPTaskTemplateRepository()

  /**
   * Returns a preview of what will be created when treatment starts:
   *  - SOP events (timeline steps) for the treatment type
   *  - Tasks per SOP event (with form info)
   *  - Prerequisite tasks (from org master data)
   * No DB writes.
   */
  async previewTreatmentStart(treatmentType: string, userProfile: UserProfile, patientId?: string) {
    try {
      const orgId = toObjectId(userProfile.orgId)
      const masterData = await this.orgMasterDataService.get(userProfile.orgId as string) as any

      // 1. Prerequisites config
      const configs: ITreatmentPrerequisiteConfig[] = masterData?.treatmentPrerequisiteConfig || []
      const prereqConfig = configs.find(
        (c: ITreatmentPrerequisiteConfig) => c.treatmentType.toUpperCase() === treatmentType.toUpperCase(),
      )
      const orgForms: any[] = masterData?.organizationForms || []

      // If patientId provided, check which forms have already been filled (by formId)
      const completedFormIds = new Set<string>()
      if (patientId) {
        const completedTasks = await Task.find({
          patientId: toObjectId(patientId),
          orgId,
          status: 'COMPLETED',
          isDelete: false,
          formId: { $exists: true, $ne: null },
        }).select('formId').lean()
        for (const t of completedTasks) {
          if ((t as any).formId) completedFormIds.add((t as any).formId)
        }
      }

      // Resolve prerequisite tasks (with formConfig + already-completed flag)
      const prerequisiteTasks = (prereqConfig?.enabled ? prereqConfig.prerequisiteTasks : []).map((t: any) => {
        let formConfig = t.formConfig || null
        if (!formConfig && t.formId) {
          const f = orgForms.find((of: any) => of.id === t.formId)
          if (f) formConfig = { enabled: true, formTitle: f.formTitle || f.name, formSubtitle: f.formSubtitle || '', fields: f.fields || [] }
        }
        const alreadyCompleted = !!(t.formId && completedFormIds.has(t.formId))
        return { ...t, formConfig, alreadyCompleted }
      })

      // 2. SOP Treatment Type
      const sopTreatmentType = await this.sopTreatmentTypeRepo.findOne({
        treatmentType: treatmentType.toUpperCase(),
        orgId,
        status: 'ACTIVE',
        isDelete: false,
      })

      let sopEvents: any[] = []
      if (sopTreatmentType) {
        const events = await this.sopEventRepo.find(
          { sopTreatmentTypeId: sopTreatmentType._id, orgId, isDelete: false },
          { sort: { order: 1 } },
        )

        for (const ev of events || []) {
          const taskTemplates = await this.sopTaskTemplateRepo.find(
            { sopEventId: ev._id, orgId, isDelete: false },
            { sort: { order: 1 } },
          )
          sopEvents.push({
            id: ev._id,
            title: ev.title,
            description: ev.description,
            order: ev.order,
            week: ev.week,
            day: ev.day,
            timeUnit: ev.timeUnit,
            tasks: (taskTemplates || []).map((t: any) => ({
              id: t._id,
              title: t.title,
              description: t.description,
              category: t.category,
              assignedRole: t.assignedRole,
              hasForm: !!(t.formConfig?.enabled),
            })),
          })
        }
      }

      return {
        data: {
          treatmentType,
          hasSOP: !!sopTreatmentType,
          sopEvents,
          prerequisitesEnabled: !!(prereqConfig?.enabled),
          prerequisiteDescription: prereqConfig?.description || '',
          prerequisiteEstimatedTime: prereqConfig?.estimatedTime || '',
          prerequisiteTasks,
          totals: {
            sopSteps: sopEvents.length,
            sopTasks: sopEvents.reduce((sum, e) => sum + (e.tasks?.length || 0), 0),
            prerequisites: prerequisiteTasks.length,
          },
        },
      }
    } catch (error: any) {
      loggerProvider.logger.error('previewTreatmentStart_Error', { error: error.message, treatmentType })
      throw error
    }
  }

  async getPrerequisitesConfig(treatmentType: string, userProfile: UserProfile) {
    try {
      const masterData = await this.orgMasterDataService.get(userProfile.orgId as string) as any
      if (!masterData) throw notFoundData('Organization master data not found')

      const configs: ITreatmentPrerequisiteConfig[] = masterData.treatmentPrerequisiteConfig || []
      const config = configs.find(
        (c: ITreatmentPrerequisiteConfig) => c.treatmentType.toUpperCase() === treatmentType.toUpperCase(),
      )

      if (!config || !config.enabled) {
        return {
          data: {
            enabled: false,
            treatmentType,
            prerequisiteTasks: [],
          },
        }
      }

      return { data: config }
    } catch (error: any) {
      loggerProvider.logger.error('getPrerequisitesConfig_Error', {
        error: error.message,
        stack: error.stack,
        treatmentType,
      })
      throw error
    }
  }

  async startTreatment(dto: TreatmentStartDto, userProfile: UserProfile) {
    try {
      const patient = await Patient.findOne({
        _id: toObjectId(dto.patientId),
        orgId: toObjectId(userProfile.orgId),
      })
      if (!patient) throw notFoundData('Patient not found')

      // Multi-instance rule: a patient can run multiple DIFFERENT SOPs concurrently,
      // but not two instances of the same SOP at once. assertSopNotAlreadyActive
      // throws 409 SOP_ALREADY_ACTIVE when a duplicate is detected (and falls back
      // to the legacy single-instance check when activeTreatments[] is empty).
      await assertSopNotAlreadyActive(
        dto.patientId,
        String(userProfile.orgId),
        dto.treatmentType,
      )

      // Look up the SOP up-front so the activeTreatments[] entry can stamp `sopId`.
      // createTimelineForPatient does this lookup again internally — that's fine,
      // it's an indexed query and `startTreatment` isn't on a hot path.
      const sopTreatmentType = await this.sopTreatmentTypeRepo.findOne({
        treatmentType: dto.treatmentType.toUpperCase(),
        orgId: toObjectId(userProfile.orgId),
        status: 'ACTIVE',
        isDelete: false,
      })

      // Generate the treatment-instance id ONCE so we can stamp it on the
      // activeTreatments[] entry, the Timeline / Task rows the SOP runner creates,
      // and the prerequisite Timeline / Task rows created in this method.
      const treatmentInstanceId = new mongoose.Types.ObjectId()

      const masterData = await this.orgMasterDataService.get(userProfile.orgId as string) as any
      if (!masterData) throw notFoundData('Organization master data not found')

      if (dto.prerequisiteAction === 'DO_LATER') {
        const configs: ITreatmentPrerequisiteConfig[] = masterData.treatmentPrerequisiteConfig || []
        const config = configs.find(
          (c: ITreatmentPrerequisiteConfig) => c.treatmentType.toUpperCase() === dto.treatmentType.toUpperCase(),
        )
        if (config?.prerequisiteTasks && config.prerequisiteTasks.length > 0) {
          // Create a "Treatment Prerequisites" timeline entry that the tasks attach to
          const prereqTimeline = await Timeline.create({
            patientId: toObjectId(dto.patientId),
            title: `${dto.treatmentType} Prerequisites`,
            description: config.description || `Prerequisite tasks for ${dto.treatmentType} treatment`,
            order: 1,
            status: 'IN_PROGRESS',
            source: 'AUTO',
            treatmentCategory: 'TREATMENT',
            treatmentInstanceId,
            scheduledDate: new Date(),
            orgId: toObjectId(userProfile.orgId),
            createdBy: toObjectId(userProfile.userId),
            updatedBy: toObjectId(userProfile.userId),
          })

          // Resolve forms once
          const orgForms: any[] = masterData.organizationForms || []

          for (const prereqTask of config.prerequisiteTasks) {
            // Resolve formConfig: prefer inline, else lookup by formId
            let resolvedFormConfig: any = prereqTask.formConfig || null
            if (!resolvedFormConfig && (prereqTask as any).formId) {
              const f = orgForms.find((of: any) => of.id === (prereqTask as any).formId && of.isActive !== false)
              if (f) {
                resolvedFormConfig = {
                  enabled: true,
                  formTitle: f.formTitle || f.name,
                  formSubtitle: f.formSubtitle || f.description || '',
                  fields: f.fields || [],
                }
              }
            }

            // Check for sibling task with same formId already completed
            // (e.g., a default patient task that uses the same form was already filled)
            let preCompleted: any = null
            if ((prereqTask as any).formId) {
              preCompleted = await Task.findOne({
                patientId: toObjectId(dto.patientId),
                orgId: toObjectId(userProfile.orgId),
                formId: (prereqTask as any).formId,
                status: TaskStatus.COMPLETED,
                isDelete: false,
              }).lean()
            }

            const taskNumber = await TasksService.Instance.getNextTaskNumber(userProfile.orgId as string)
            await Task.create({
              title: prereqTask.title,
              taskNumber,
              description: prereqTask.description || (prereqTask as any).subtitle || '',
              category: prereqTask.category || 'INVESTIGATION',
              assignedRole: prereqTask.assignedRole,
              assignToUserId: toObjectId(userProfile.userId),
              patientId: toObjectId(dto.patientId),
              orgId: toObjectId(userProfile.orgId),
              status: preCompleted ? TaskStatus.COMPLETED : TaskStatus.PENDING,
              completedDate: preCompleted ? new Date() : undefined,
              formId: (prereqTask as any).formId || undefined,
              formConfig: resolvedFormConfig || undefined,
              formData: preCompleted?.formData || undefined,
              formCompletedAt: preCompleted ? new Date() : undefined,
              formCompletedBy: preCompleted ? toObjectId(userProfile.userId) : undefined,
              // Carry the reviewing-doctor through from prereq config — completion fires the
              // review-task spawn handler in task.service.
              reviewerDoctorId: prereqTask.reviewerDoctorId ? toObjectId(prereqTask.reviewerDoctorId) : undefined,
              isSystemManaged: true,
              taskType: prereqTask.category || 'INVESTIGATION',
              treatmentCategory: 'TREATMENT',
              treatmentInstanceId,
              timelineId: prereqTimeline._id,
              createdBy: toObjectId(userProfile.userId),
              updatedBy: toObjectId(userProfile.userId),
            } as any)
          }
        }
      }

      // Multi-instance write: push the new instance onto activeTreatments[] AND
      // keep the legacy single-instance fields (`treatmentType`, `status`) populated
      // as a write-through shim so single-instance readers keep working until the
      // FE adapter (PR 2) lands. The legacy shim mirrors the MOST RECENT active
      // instance — sufficient for the existing UI which shows one chip.
      const startedAt = new Date()
      await Patient.updateOne(
        { _id: toObjectId(dto.patientId) },
        {
          $push: {
            activeTreatments: {
              instanceId: treatmentInstanceId,
              treatmentType: dto.treatmentType,
              sopId: sopTreatmentType?._id,
              status: 'ACTIVE',
              startedAt,
            },
          } as any,
          $set: {
            treatmentType: dto.treatmentType,
            status: 'IN_TREATMENT',
          } as any,
        } as any,
      )

      // Create SOP timeline (timeline events + tasks per SOP event)
      let timelineResult: any = null
      try {
        timelineResult = await PatientTimelineService.Instance.createTimelineForPatient(
          dto.patientId,
          dto.treatmentType,
          startedAt,
          userProfile,
          'TREATMENT',
          { treatmentInstanceId: String(treatmentInstanceId) },
        )
      } catch (err: any) {
        loggerProvider.logger.error('startTreatment_TimelineCreation_Error', { error: err.message, patientId: dto.patientId })
      }

      return {
        message: 'Treatment started successfully',
        data: {
          patientId: dto.patientId,
          treatmentType: dto.treatmentType,
          treatmentInstanceId: String(treatmentInstanceId),
          prerequisiteAction: dto.prerequisiteAction,
          timeline: timelineResult,
        },
      }
    } catch (error: any) {
      loggerProvider.logger.error('startTreatment_Error', {
        error: error.message,
        stack: error.stack,
        patientId: dto.patientId,
      })
      throw error
    }
  }

  async submitPrerequisites(dto: PrerequisiteSubmissionDto, userProfile: UserProfile) {
    try {
      const patient = await Patient.findOne({
        _id: toObjectId(dto.patientId),
        orgId: toObjectId(userProfile.orgId),
      })
      if (!patient) throw notFoundData('Patient not found')

      const masterData = await this.orgMasterDataService.get(userProfile.orgId as string) as any
      if (!masterData) throw notFoundData('Organization master data not found')

      const configs: ITreatmentPrerequisiteConfig[] = masterData.treatmentPrerequisiteConfig || []
      const config = configs.find(
        (c: ITreatmentPrerequisiteConfig) => c.treatmentType.toUpperCase() === dto.treatmentType.toUpperCase(),
      )

      if (!config) throw notFoundData('Treatment prerequisite config not found')

      const allErrors: Array<{ taskId: string; errors: any[] }> = []

      // Validate every task form up-front so we either accept the whole batch
      // or reject it (avoids leaving half the prereqs persisted on validation
      // failure further down the loop).
      for (const taskForm of dto.taskForms) {
        const prereqTask = config.prerequisiteTasks.find((t: IPrerequisiteTask) => t.id === taskForm.taskId)
        if (!prereqTask?.formConfig?.enabled) continue

        const validationResult = this.formValidationService.validate(
          taskForm.formData,
          prereqTask.formConfig.fields,
        )

        if (!validationResult.valid) {
          allErrors.push({ taskId: taskForm.taskId, errors: validationResult.errors })
        }
      }

      if (allErrors.length > 0) {
        return { message: 'Validation failed', data: { errors: allErrors } }
      }
      // NOTE: Patient-doc write-through (saveTo paths) was removed. Form answers
      // are now persisted exclusively to the `form_responses` collection by
      // FormResponseService, keyed by `fieldKey` — see the per-task block below
      // that runs after each prereq Task is created.

      // Create a "Treatment Prerequisites" timeline entry (COMPLETED) and link tasks to it
      const orgFormsForSubmit: any[] = masterData.organizationForms || []
      const prereqTimeline = await Timeline.create({
        patientId: toObjectId(dto.patientId),
        title: `${dto.treatmentType} Prerequisites`,
        description: config.description || `Prerequisite tasks for ${dto.treatmentType} treatment`,
        order: 1,
        status: 'COMPLETED',
        source: 'AUTO',
        treatmentCategory: 'TREATMENT',
        scheduledDate: new Date(),
        completedDate: new Date(),
        orgId: toObjectId(userProfile.orgId),
        createdBy: toObjectId(userProfile.userId),
        updatedBy: toObjectId(userProfile.userId),
      })

      // Create tasks as COMPLETED, linked to the prereq timeline
      for (const prereqTask of config.prerequisiteTasks) {
        const taskForm = dto.taskForms.find((t) => t.taskId === prereqTask.id)

        // Resolve formConfig: prefer inline, else lookup by formId
        let resolvedFormConfig: any = prereqTask.formConfig || null
        if (!resolvedFormConfig && (prereqTask as any).formId) {
          const f = orgFormsForSubmit.find((of: any) => of.id === (prereqTask as any).formId && of.isActive !== false)
          if (f) {
            resolvedFormConfig = {
              enabled: true,
              formTitle: f.formTitle || f.name,
              formSubtitle: f.formSubtitle || f.description || '',
              fields: f.fields || [],
            }
          }
        }

        const taskNumber = await TasksService.Instance.getNextTaskNumber(userProfile.orgId as string)
        const createdTask = await Task.create({
          title: prereqTask.title,
          taskNumber,
          description: prereqTask.description || (prereqTask as any).subtitle || '',
          category: prereqTask.category || 'INVESTIGATION',
          assignedRole: prereqTask.assignedRole,
          assignToUserId: toObjectId(userProfile.userId),
          patientId: toObjectId(dto.patientId),
          orgId: toObjectId(userProfile.orgId),
          status: TaskStatus.COMPLETED,
          completedDate: new Date(),
          formId: (prereqTask as any).formId || undefined, // for dedupe
          formConfig: resolvedFormConfig || undefined,
          formData: taskForm?.formData || undefined,
          formCompletedAt: new Date(),
          formCompletedBy: toObjectId(userProfile.userId),
          isSystemManaged: true,
          taskType: prereqTask.category || 'INVESTIGATION',
          treatmentCategory: 'TREATMENT',
          timelineId: prereqTimeline._id,
          createdBy: toObjectId(userProfile.userId),
          updatedBy: toObjectId(userProfile.userId),
        } as any)

        // Emit per-field form_responses rows for this prereq submission. Mirrors
        // the path in TasksService.submitTaskForm — required so prereq answers
        // show up in the patient view alongside answers from regular tasks.
        if (taskForm?.formData && resolvedFormConfig?.fields?.length && (prereqTask as any).formId) {
          const rows = FormResponseService.Instance.buildRows({
            orgId: String(userProfile.orgId),
            patientId: String(dto.patientId),
            formId: String((prereqTask as any).formId),
            taskId: String((createdTask as any)._id),
            submittedBy: String(userProfile.userId),
            formData: taskForm.formData,
            fields: resolvedFormConfig.fields,
          })
          await FormResponseService.Instance.insertSubmission(rows)
        }
      }

      // Update patient treatment status
      await Patient.updateOne(
        { _id: toObjectId(dto.patientId) },
        { $set: { treatmentType: dto.treatmentType, status: 'IN_TREATMENT' } },
      )

      // Create SOP timeline now that prerequisites are done
      let timelineResult: any = null
      try {
        timelineResult = await PatientTimelineService.Instance.createTimelineForPatient(
          dto.patientId,
          dto.treatmentType,
          new Date(),
          userProfile,
        )
      } catch (err: any) {
        loggerProvider.logger.error('submitPrerequisites_TimelineCreation_Error', { error: err.message })
      }

      return {
        message: 'Prerequisites submitted and treatment started successfully',
        data: {
          patientId: dto.patientId,
          treatmentType: dto.treatmentType,
          tasksCompleted: config.prerequisiteTasks.length,
          timeline: timelineResult,
        },
      }
    } catch (error: any) {
      loggerProvider.logger.error('submitPrerequisites_Error', {
        error: error.message,
        stack: error.stack,
        patientId: dto.patientId,
      })
      throw error
    }
  }

  // Complete one treatment instance.
  // - If `treatmentInstanceId` is provided, validate it points at an ACTIVE
  //   entry in `patient.activeTreatments[]` and complete just that one.
  // - If omitted and exactly ONE treatment is active, auto-select it.
  // - If omitted and >1 are active, reject with 400 TREATMENT_INSTANCE_REQUIRED.
  // - If `activeTreatments[]` is empty but the legacy `patient.status === 'IN_TREATMENT'`
  //   flag is on, fall back to closing that legacy single-instance treatment.
  //
  // Per-instance gate scopes the open-work query by `treatmentInstanceId`, so
  // completing one treatment doesn't block on a sibling's open tasks.
  // Legacy shim: when the last active treatment finishes, `treatmentType` is
  // cleared and `status` flips to `TREATMENT_COMPLETED`.
  async completeTreatment(
    patientId: string,
    userProfile: UserProfile,
    opts: { treatmentInstanceId?: string } = {},
  ) {
    try {
      const orgId = String(userProfile.orgId)
      const userId = String(userProfile.userId)

      const patient = await Patient.findOne({
        _id: toObjectId(patientId),
        orgId: toObjectId(orgId),
      })
      if (!patient) throw notFoundData('Patient not found')

      const allActive: any[] = ((patient as any)?.activeTreatments ?? [])
        .filter((t: any) => t.status === 'ACTIVE')

      // Resolve which instance to complete.
      let treatmentInstanceId: mongoose.Types.ObjectId | null = null
      if (opts.treatmentInstanceId) {
        const wanted = String(opts.treatmentInstanceId)
        const match = allActive.find((t: any) => String(t.instanceId) === wanted)
        if (!match) throw badRequest('Selected treatment instance is not active for this patient.')
        treatmentInstanceId = match.instanceId
      } else if (allActive.length === 1) {
        treatmentInstanceId = allActive[0].instanceId
      } else if (allActive.length > 1) {
        const err: any = badRequest('Multiple active treatments — specify which one to complete.')
        ;(err.error as any).code = 'TREATMENT_INSTANCE_REQUIRED'
        ;(err.error as any).activeTreatments = allActive.map((t: any) => ({
          instanceId: String(t.instanceId),
          treatmentType: t.treatmentType,
          startedAt: t.startedAt,
        }))
        throw err
      } else if ((patient as any).status !== 'IN_TREATMENT') {
        throw badRequest('No active treatment to complete')
      }

      // Per-instance gate when we have an id; fall back to global lane gate for
      // legacy single-instance patients.
      if (treatmentInstanceId) {
        await assertAllTasksTerminalForInstance(patientId, orgId, 'TREATMENT', String(treatmentInstanceId))
      } else {
        await assertAllTasksTerminal(patientId, orgId, 'TREATMENT')
      }

      const completedAt = new Date()

      // Close still-active treatment timeline rows. Narrow by instance when
      // present so a sibling's events aren't accidentally closed.
      const timelineFilter: any = {
        patientId: toObjectId(patientId),
        orgId: toObjectId(orgId),
        treatmentCategory: 'TREATMENT',
        status: { $nin: ['COMPLETED', 'CANCELLED'] },
        isDelete: false,
      }
      if (treatmentInstanceId) timelineFilter.treatmentInstanceId = treatmentInstanceId
      await Timeline.updateMany(timelineFilter, {
        $set: {
          status: 'COMPLETED',
          completedDate: completedAt,
          updatedBy: toObjectId(userId),
        },
      } as any)

      // Flip the activeTreatments[] entry to COMPLETED (when we picked one).
      if (treatmentInstanceId) {
        await Patient.updateOne(
          { _id: toObjectId(patientId), 'activeTreatments.instanceId': treatmentInstanceId } as any,
          {
            $set: {
              'activeTreatments.$.status': 'COMPLETED',
              'activeTreatments.$.endedAt': completedAt,
            } as any,
          } as any,
        )
      }

      // Recompute the legacy single-instance shim. Mirror the most-recent
      // remaining ACTIVE treatment; clear when none remain.
      const updated = await Patient.findOne({ _id: toObjectId(patientId) }).lean()
      const stillActive: any[] = ((updated as any)?.activeTreatments ?? [])
        .filter((t: any) => t.status === 'ACTIVE')
      if (stillActive.length === 0) {
        await Patient.updateOne(
          { _id: toObjectId(patientId) },
          { $set: { treatmentType: null, status: 'TREATMENT_COMPLETED' } as any } as any,
        )
      } else {
        // Pick the most-recent one for the legacy chip.
        const latest = [...stillActive].sort(
          (a: any, b: any) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime(),
        )[0]
        await Patient.updateOne(
          { _id: toObjectId(patientId) },
          { $set: { treatmentType: latest.treatmentType, status: 'IN_TREATMENT' } as any } as any,
        )
      }

      return {
        message: 'Treatment completed successfully',
        data: {
          patientId,
          treatmentInstanceId: treatmentInstanceId ? String(treatmentInstanceId) : null,
          completedAt,
        },
      }
    } catch (error: any) {
      loggerProvider.logger.error('completeTreatment_Error', {
        error: error.message,
        stack: error.stack,
        patientId,
      })
      throw error
    }
  }

  // Admit a patient to IPD, scoped to a specific treatment instance.
  // - If `treatmentInstanceId` is provided, validate it points at an ACTIVE entry
  //   in `patient.activeTreatments[]`.
  // - If omitted and the patient has exactly ONE active treatment, auto-select it.
  // - If omitted and the patient has >1 active treatment, reject with 400
  //   TREATMENT_INSTANCE_REQUIRED — the FE picker must surface the choice.
  // - If omitted and the patient has 0 active treatments, fall back to admitting
  //   without a treatment scope (legacy behaviour) so an org that uses IPD as a
  //   stand-alone flow keeps working until PR 3 ships the FE picker.
  //
  // Materialises the org's IPD SOP via the same SOP runner the treatment side
  // uses, stamped with `treatmentCategory:'IPD'` and the new `ipdInstanceId`.
  async admitIpd(
    patientId: string,
    userProfile: UserProfile,
    opts: { treatmentInstanceId?: string } = {},
  ) {
    try {
      const orgId = String(userProfile.orgId)
      const userIdStr = String(userProfile.userId)

      const patient = await Patient.findOne({
        _id: toObjectId(patientId),
        orgId: toObjectId(orgId),
      })
      if (!patient) throw notFoundData('Patient not found')

      // Resolve which treatment instance this IPD belongs to.
      const activeTreatments: any[] = ((patient as any)?.activeTreatments ?? [])
        .filter((t: any) => t.status === 'ACTIVE')
      let treatmentInstanceId: mongoose.Types.ObjectId | null = null
      if (opts.treatmentInstanceId) {
        const wanted = String(opts.treatmentInstanceId)
        const match = activeTreatments.find((t: any) => String(t.instanceId) === wanted)
        if (!match) {
          throw badRequest('Selected treatment instance is not active for this patient.')
        }
        treatmentInstanceId = match.instanceId
      } else if (activeTreatments.length === 1) {
        treatmentInstanceId = activeTreatments[0].instanceId
      } else if (activeTreatments.length > 1) {
        const err: any = badRequest('Multiple active treatments — specify which one this IPD admission is for.')
        ;(err.error as any).code = 'TREATMENT_INSTANCE_REQUIRED'
        ;(err.error as any).activeTreatments = activeTreatments.map((t: any) => ({
          instanceId: String(t.instanceId),
          treatmentType: t.treatmentType,
          startedAt: t.startedAt,
        }))
        throw err
      }

      // Duplicate-IPD gate. Per-treatment-instance when we have one; falls back
      // to the legacy global `ipd.active` check (inside the helper) when we don't.
      if (treatmentInstanceId) {
        await assertNoActiveIpdForInstance(patientId, orgId, String(treatmentInstanceId))
      } else {
        await assertNoActiveTreatment(patientId, orgId, 'IPD')
      }

      // Locate the org's IPD SOP — exactly one is expected per org (unique partial
      // index in the model). The createTimelineForPatient call below also does
      // this lookup; this preflight lets us return a clearer error.
      const ipdSop = await this.sopTreatmentTypeRepo.findOne({
        category: 'IPD',
        orgId: toObjectId(orgId),
        status: 'ACTIVE',
        isDelete: false,
      } as any)
      if (!ipdSop) {
        throw badRequest('No active IPD SOP configured for this organization. Create one under SOP Configuration first.')
      }

      const startedAt = new Date()
      const ipdInstanceId = new mongoose.Types.ObjectId()

      let timelineResult: any = null
      try {
        timelineResult = await PatientTimelineService.Instance.createTimelineForPatient(
          patientId,
          (ipdSop as any).treatmentType || 'IPD',
          startedAt,
          userProfile,
          'IPD',
          {
            treatmentInstanceId: treatmentInstanceId ? String(treatmentInstanceId) : undefined,
            ipdInstanceId: String(ipdInstanceId),
          },
        )
      } catch (err: any) {
        loggerProvider.logger.error('admitIpd_TimelineCreation_Error', { error: err.message, patientId })
        throw err
      }

      // Push to ipds[] AND mirror the most-recent active admission onto the
      // legacy `patient.ipd` single-instance fields so old readers keep working.
      await Patient.updateOne(
        { _id: toObjectId(patientId), orgId: toObjectId(orgId) },
        {
          $push: {
            ipds: {
              instanceId: ipdInstanceId,
              treatmentInstanceId: treatmentInstanceId ?? null,
              sopId: (ipdSop as any)._id,
              status: 'ACTIVE',
              startedAt,
            },
          } as any,
          $set: {
            'ipd.active': true,
            'ipd.startedAt': startedAt,
            'ipd.endedAt': null,
          } as any,
        } as any,
      )

      loggerProvider.logger.info('admitIpd_Success', {
        patientId,
        userId: userIdStr,
        ipdInstanceId: String(ipdInstanceId),
        treatmentInstanceId: treatmentInstanceId ? String(treatmentInstanceId) : null,
        taskCount: timelineResult?.taskCount || 0,
      })

      return {
        message: 'Patient admitted to IPD',
        data: {
          patientId,
          ipdInstanceId: String(ipdInstanceId),
          treatmentInstanceId: treatmentInstanceId ? String(treatmentInstanceId) : null,
          startedAt,
          timeline: timelineResult,
        },
      }
    } catch (error: any) {
      loggerProvider.logger.error('admitIpd_Error', { error: error.message, stack: error.stack, patientId })
      throw error
    }
  }

  // Discharge a specific IPD admission.
  // - If `ipdInstanceId` is provided, validate it points at an ACTIVE entry in
  //   `patient.ipds[]` and discharge just that one.
  // - If omitted and exactly ONE IPD is active, auto-select it.
  // - If omitted and >1 IPDs are active, reject with 400 IPD_INSTANCE_REQUIRED.
  // - If `ipds[]` is empty but the legacy `patient.ipd.active` flag is on,
  //   close that legacy single-IPD record (backward compatibility for the
  //   migration window — drops in PR 4).
  //
  // Per-instance task gate scopes the open-work query by `ipdInstanceId`, so
  // discharging IPD-A does NOT block on IPD-B's tasks.
  async endIpd(
    patientId: string,
    userProfile: UserProfile,
    opts: { ipdInstanceId?: string } = {},
  ) {
    try {
      const orgId = String(userProfile.orgId)
      const userId = String(userProfile.userId)

      const patient = await Patient.findOne({
        _id: toObjectId(patientId),
        orgId: toObjectId(orgId),
      })
      if (!patient) throw notFoundData('Patient not found')

      const allIpds: any[] = (patient as any)?.ipds ?? []
      const activeIpds: any[] = allIpds.filter((i: any) => i.status === 'ACTIVE')

      // Resolve which admission this discharge applies to.
      let ipdInstanceId: mongoose.Types.ObjectId | null = null
      if (opts.ipdInstanceId) {
        const wanted = String(opts.ipdInstanceId)
        const match = activeIpds.find((i: any) => String(i.instanceId) === wanted)
        if (!match) throw badRequest('Selected IPD instance is not active for this patient.')
        ipdInstanceId = match.instanceId
      } else if (activeIpds.length === 1) {
        ipdInstanceId = activeIpds[0].instanceId
      } else if (activeIpds.length > 1) {
        const err: any = badRequest('Multiple active IPDs — specify which admission to discharge.')
        ;(err.error as any).code = 'IPD_INSTANCE_REQUIRED'
        ;(err.error as any).activeIpds = activeIpds.map((i: any) => ({
          instanceId: String(i.instanceId),
          treatmentInstanceId: i.treatmentInstanceId ? String(i.treatmentInstanceId) : null,
          startedAt: i.startedAt,
        }))
        throw err
      } else if (!(patient as any)?.ipd?.active) {
        // No multi-instance admissions AND legacy flag is off → nothing to discharge.
        throw badRequest('Patient is not currently admitted to IPD')
      }

      // Per-instance gate when we have an id; fall back to global lane gate for
      // legacy admissions (no `ipdInstanceId` to scope by).
      if (ipdInstanceId) {
        await assertAllTasksTerminalForInstance(patientId, orgId, 'IPD', String(ipdInstanceId))
      } else {
        await assertAllTasksTerminal(patientId, orgId, 'IPD')
      }

      const endedAt = new Date()

      // Close IPD timeline rows. Narrow by ipdInstanceId when present so a
      // sibling IPD's events aren't accidentally closed.
      const timelineFilter: any = {
        patientId: toObjectId(patientId),
        orgId: toObjectId(orgId),
        treatmentCategory: 'IPD',
        status: { $nin: ['COMPLETED', 'CANCELLED'] },
        isDelete: false,
      }
      if (ipdInstanceId) timelineFilter.ipdInstanceId = ipdInstanceId
      await Timeline.updateMany(timelineFilter, {
        $set: {
          status: 'COMPLETED',
          completedDate: endedAt,
          updatedBy: toObjectId(userId),
        },
      } as any)

      // Flip the ipds[] entry to DISCHARGED (when we picked one) and recompute
      // the legacy single-instance shim from whatever remains active.
      if (ipdInstanceId) {
        await Patient.updateOne(
          { _id: toObjectId(patientId), 'ipds.instanceId': ipdInstanceId } as any,
          {
            $set: {
              'ipds.$.status': 'DISCHARGED',
              'ipds.$.endedAt': endedAt,
            } as any,
          } as any,
        )
      }

      // Re-read patient to compute the legacy shim from the latest state of ipds[].
      const updated = await Patient.findOne({ _id: toObjectId(patientId) }).lean()
      const stillActive = ((updated as any)?.ipds ?? []).some((i: any) => i.status === 'ACTIVE')
      await Patient.updateOne(
        { _id: toObjectId(patientId) },
        {
          $set: {
            'ipd.active': stillActive,
            'ipd.endedAt': stillActive ? null : endedAt,
          } as any,
        } as any,
      )

      return {
        message: 'Patient discharged from IPD',
        data: {
          patientId,
          ipdInstanceId: ipdInstanceId ? String(ipdInstanceId) : null,
          endedAt,
        },
      }
    } catch (error: any) {
      loggerProvider.logger.error('endIpd_Error', { error: error.message, stack: error.stack, patientId })
      throw error
    }
  }

  // Read-side: full IPD history for a patient. The IPD tab's history list calls
  // this to surface past admissions; picking one scopes the timeline list below.
  // Sorted newest-first so the most recent admission lands at the top of the list
  // (independent of how the timeline itself is sorted — the IPD tab now sorts
  // OLDEST-first inside an admission).
  async listPatientIpds(patientId: string, userProfile: UserProfile) {
    try {
      const orgId = String(userProfile.orgId)
      const patient = await Patient.findOne({
        _id: toObjectId(patientId),
        orgId: toObjectId(orgId),
      }).lean()
      if (!patient) throw notFoundData('Patient not found')

      const ipds: any[] = [...((patient as any)?.ipds ?? [])]
      // Newest-first.
      ipds.sort((a: any, b: any) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime())

      // If the new array is empty but the legacy single-IPD flag exists, surface
      // it as a single synthetic row so the FE history list still has something
      // to show during the migration window.
      let rows = ipds.map((i: any) => ({
        instanceId: String(i.instanceId),
        treatmentInstanceId: i.treatmentInstanceId ? String(i.treatmentInstanceId) : null,
        sopId: i.sopId ? String(i.sopId) : null,
        status: i.status,
        startedAt: i.startedAt,
        endedAt: i.endedAt ?? null,
      }))

      if (rows.length === 0 && (patient as any)?.ipd?.startedAt) {
        rows = [
          {
            instanceId: 'legacy',
            treatmentInstanceId: null,
            sopId: null,
            status: (patient as any).ipd.active ? 'ACTIVE' : 'DISCHARGED',
            startedAt: (patient as any).ipd.startedAt,
            endedAt: (patient as any).ipd.endedAt ?? null,
          },
        ]
      }

      // Double-nested list shape — FE list parser keys off `data.data[]` + `data.total`.
      // The `patientId` echo lives at the top level of `data` (alongside `data` + `total`)
      // for caller convenience; the FE parser ignores extra siblings.
      return {
        message: 'IPD admissions retrieved',
        data: {
          patientId,
          data: rows,
          total: rows.length,
        },
      }
    } catch (error: any) {
      loggerProvider.logger.error('listPatientIpds_Error', { error: error.message, stack: error.stack, patientId })
      throw error
    }
  }

  public static get Instance(): TreatmentFlowService {
    if (isNil(this.instance)) this.instance = new TreatmentFlowService()
    return this.instance
  }
}
