/**
 * Humanizer Node
 *
 * Converts raw tool output to simple, concise messages.
 * Frontend handles displaying detailed data from the result object.
 */

import { CopilotGraphState } from '../graph/state'

/**
 * Humanizer Node - LangGraph node function
 * Returns simple messages - frontend displays the actual data
 */
export async function humanizerNode(state: CopilotGraphState): Promise<Partial<CopilotGraphState>> {
  const { agentResponse, error } = state

  // Handle errors
  if (error) {
    return {
      humanizedMessage: `Something went wrong: ${error}`,
    }
  }

  // Extract raw data
  const rawResult = agentResponse?.result

  // Multi-step result from universal agent (has finalAnswer from LLM reasoning)
  if (rawResult?.finalAnswer && typeof rawResult.finalAnswer === 'string') {
    return { humanizedMessage: rawResult.finalAnswer }
  }

  // If result has a message property, use it directly
  if (rawResult?.message && typeof rawResult.message === 'string') {
    return { humanizedMessage: rawResult.message }
  }

  // Multiple matches disambiguation
  if (rawResult?.multipleMatches) {
    const count = rawResult.leads?.length || rawResult.patients?.length || 0
    return { humanizedMessage: `Found ${count} matches. Please select one.` }
  }

  // Array of records
  if (Array.isArray(rawResult)) {
    const count = rawResult.length
    if (count === 0) {
      return { humanizedMessage: 'No records found.' }
    }
    return { humanizedMessage: `Found ${count} records.` }
  }

  // Paginated result { rows: [], count: N }
  if (rawResult?.rows && Array.isArray(rawResult.rows)) {
    const count = rawResult.count || rawResult.rows.length
    if (count === 0) {
      return { humanizedMessage: 'No records found.' }
    }
    return { humanizedMessage: `Found ${count} records.` }
  }

  // Single lead
  if (rawResult?.leadId && rawResult?.name) {
    return { humanizedMessage: `Lead details for ${rawResult.name}.` }
  }

  // Single patient info
  if (rawResult?.patientId && rawResult?.name) {
    return { humanizedMessage: `Patient details for ${rawResult.name}.` }
  }

  // Appointment list
  if (rawResult?.appointments && Array.isArray(rawResult.appointments)) {
    return { humanizedMessage: `Found ${rawResult.appointments.length} appointments.` }
  }

  // Availability slots
  if (rawResult?.slots || rawResult?.availableSlots) {
    const slots = rawResult.slots || rawResult.availableSlots
    const count = Array.isArray(slots) ? slots.length : 0
    return { humanizedMessage: `Found ${count} available slots.` }
  }

  // Task list
  if (rawResult?.tasks) {
    return { humanizedMessage: `Found ${rawResult.tasks.length} tasks.` }
  }

  // WhatsApp history
  if (rawResult?.messages || rawResult?.chatHistory) {
    const data = rawResult.messages || rawResult.chatHistory
    const count = Array.isArray(data) ? data.length : 0
    return { humanizedMessage: `Found ${count} messages.` }
  }

  // Error from service
  if (rawResult?.error) {
    return { humanizedMessage: `Error: ${rawResult.error}` }
  }

  // Fallback
  return { humanizedMessage: 'Here is the result.' }
}

/**
 * Response Formatter Node - Formats final response
 */
export async function responseFormatterNode(state: CopilotGraphState): Promise<Partial<CopilotGraphState>> {
  const { agentResponse, toolsUsed, humanizedMessage, error } = state

  if (error) {
    return {
      finalResponse: {
        success: false,
        orchestrator: 'LangGraph',
        error,
        message: humanizedMessage || `Something went wrong: ${error}`,
      },
    }
  }

  return {
    finalResponse: {
      success: true,
      orchestrator: 'LangGraph',
      message: humanizedMessage || undefined,
      result: agentResponse,
      metadata: {
        toolsUsed,
        graphExecution: true,
        humanized: !!humanizedMessage,
        timestamp: new Date().toISOString(),
      },
    },
  }
}
