/**
 * Copilot Tool Registry
 *
 * Thin bridge between LangGraph agents and existing backend services.
 * Reuses the existing MCP handleToolCall() which already maps tool names
 * to service calls with input validation and error handling.
 *
 * This means agents call the SAME code path as MCP clients,
 * just without the HTTP/transport overhead.
 */

import { handleToolCall } from '../../mcp/tools/handlers'
import { UserProfile } from '../../typings'
import { LoggerProvider } from '../../provider'
import { PatientService, LeadService } from '../../service'
import { runEditLeadTool } from './editLead.handler'
import { runBookAppointmentTool } from './bookAppointment.handler'
import { getCopilotSessionId } from '../runtime'

const logger = LoggerProvider.Instance.logger

/**
 * Execute a tool by name, routing through the existing MCP handler.
 * This ensures agents use the same validated, tested code path as MCP.
 *
 * Special cases bypass MCP Joi validation when the schema doesn't match
 * actual DB data formats (e.g. mobile numbers, source enums).
 */
export async function executeTool(
  toolName: string,
  params: any,
  userProfile: UserProfile,
  context?: { sessionId?: any },
): Promise<any> {
  const startTime = Date.now()
  logger.info(`[CopilotTool] Executing: ${toolName}`, { params })

  try {
    // --- editLead: multi-turn flow with its own session state ---
    // Always handled in-process (never goes through MCP joi/handleToolCall).
    if (toolName === 'editLead') {
      const sessionId = context?.sessionId || getCopilotSessionId()
      const result = await runEditLeadTool(params || {}, userProfile, sessionId)
      const duration = Date.now() - startTime
      logger.info(`[CopilotTool] editLead (${result.cardType}) completed in ${duration}ms`)
      return result
    }

    // --- bookAppointment: copilot multi-turn flow.
    // Replaces the MCP handler (which was a single-call book) with the
    // identifier → existing-check → form flow. The form's submission
    // payload never reaches this path — it's intercepted before the LLM
    // in actions.ts / runtime.ts.
    if (toolName === 'bookAppointment') {
      const sessionId = context?.sessionId || getCopilotSessionId()
      const result = await runBookAppointmentTool(params || {}, userProfile, sessionId)
      const duration = Date.now() - startTime
      logger.info(`[CopilotTool] bookAppointment (${result.cardType}) completed in ${duration}ms`)
      return result
    }

    // --- listPatient: mobile/referenceId search ---
    // MCP Joi expects exactly 10 digits, but DB stores full numbers (e.g. "917378060913").
    if (toolName === 'listPatient' && (params.mobileNumber || params.referenceId)) {
      const searchValue = params.mobileNumber || params.referenceId
      const query: any = {
        orgId: userProfile.orgId,
        $or: [
          { mobileNumber: { $regex: searchValue, $options: 'i' } },
          { referenceId: { $regex: searchValue, $options: 'i' } },
        ],
      }
      const result = await PatientService.Instance.getPatient(query)
      const duration = Date.now() - startTime
      logger.info(`[CopilotTool] ${toolName} (direct mobile/ref search) completed in ${duration}ms, records: ${result?.length || 0}`)
      return result
    }

    // --- getPatientReports: Joi requires patientName, but patientId alone is enough ---
    // The resolvePatientId function accepts either, but Joi blocks patientId-only calls.
    if (toolName === 'getPatientReports' && params.patientId && !params.patientName) {
      const result = await PatientService.Instance.getReport({
        patientId: params.patientId,
        orgId: userProfile.orgId,
      })
      const duration = Date.now() - startTime
      logger.info(`[CopilotTool] ${toolName} (direct by patientId) completed in ${duration}ms`)
      return result
    }

    // --- getLeadList: source filter ---
    // MCP Joi schema doesn't include WHATSAPP/INSTAGRAM/FACEBOOK in the source enum,
    // but these values exist in the DB. Bypass Joi for source-filtered queries.
    if (toolName === 'getLeadList' && params.source) {
      const result = await LeadService.Instance.getLeadListForAgent(params, userProfile)
      const duration = Date.now() - startTime
      logger.info(`[CopilotTool] ${toolName} (direct with source) completed in ${duration}ms`)
      return result
    }

    // --- getLeadsReport: always bypass Joi (no schema exists for it) ---
    // The service emits a rich shape (column defs as {key,label}[], rows as
    // objects, summary split byStatus/bySource). The frontend's
    // LeadsReportDownloadCard wants a flat shape: string headers, rows as
    // arrays in column order, and a single flat summary map. Reshape here
    // so the service stays general-purpose.
    if (toolName === 'getLeadsReport') {
      const result: any = await LeadService.Instance.getLeadsReport(params || {}, userProfile)
      const duration = Date.now() - startTime
      const columnDefs: { key: string; label: string }[] = result.headers || []
      const headers = columnDefs.map((c) => c.label)
      const keys = columnDefs.map((c) => c.key)
      const rows = (result.rows || []).map((r: any) => keys.map((k) => r?.[k] ?? null))
      const summary = {
        ...(result.summary?.byStatus ?? {}),
        ...(result.summary?.bySource ?? {}),
      }
      const totalCount = result.totalCount ?? rows.length
      logger.info(`[CopilotTool] getLeadsReport completed in ${duration}ms, rows: ${totalCount}`)
      return { headers, rows, summary, totalCount }
    }

    const result = await handleToolCall(toolName, params, userProfile)
    const duration = Date.now() - startTime
    logger.info(`[CopilotTool] ${toolName} completed in ${duration}ms`)
    return result
  } catch (error: any) {
    const duration = Date.now() - startTime
    logger.error(`[CopilotTool] ${toolName} failed in ${duration}ms: ${error.message}`)
    return { error: error.message }
  }
}

/**
 * All available tool names across all domains.
 * The universal agent has access to every tool.
 */
export const allToolNames = [
  'addNewPatients', 'listPatient', 'getPatientReports', 'addPatientHistory',
  'getPatientHistory', 'getPatientFullInfo', 'uploadReportForPatient',
  'addNewLead', 'updateLead', 'editLead', 'getLeadList', 'getLeadsReport', 'addActivity', 'addCallActivity',
  'getLeadFullInfo', 'updateLeadFollowup', 'blockLead',
  'bookAppointment', 'getAppointments', 'checkAvailability', 'cancelAppointment',
  'rescheduleAppointment', 'sendAddressToUser',
  'addNewDoctor', 'listDoctors',
  'sendWhatsappMessage', 'sendWhatsappTemplateMessage', 'sendReplyBackMediaToUser', 'getWhatsAppHistory',
  // Task tools — surface the new /mcp/task tools to the universal agent so
  // the LLM can plan task-management flows alongside lead/appointment flows.
  'createTask', 'addNewTask', 'updateTask', 'deleteTask', 'getTask', 'listTasks', 'getTasks',
  'markTaskCompleted', 'updateTaskStatus', 'getTodaysTasks', 'getPendingTasks', 'getOverdueTasks',
  'getTaskHistory', 'addTaskSubtask', 'updateTaskSubtask', 'summarizeTasks',
] as const
