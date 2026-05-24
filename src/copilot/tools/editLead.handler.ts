/**
 * editLead Tool Handler
 *
 * Multi-turn flow for editing a lead from the copilot:
 *   Turn 1: user says "edit lead" → identifier is missing → return a card
 *           asking for phone/lead number, mark session.pendingTool = "editLead".
 *   Turn 2: user replies with the number → orchestrator routes the message
 *           straight back here as `identifier` (bypassing the LLM).
 *
 * Returns the same envelope shape that the frontend expects:
 *   { toolName, cardType, rawData, message }
 */

import mongoose from 'mongoose'
import { LeadService } from '../../service'
import { UserProfile } from '../../typings'
import { CopilotSessionService } from '../session.service'
import { LoggerProvider } from '../../provider'

const logger = LoggerProvider.Instance.logger

export interface EditLeadToolResult {
  toolName: 'editLead'
  cardType: 'LeadIdentifier' | 'LeadSelectionList' | 'EditLeadForm' | 'MessageOnly'
  rawData: any
  message: string
}

function toLeadSummary(lead: any) {
  return {
    leadId: lead._id || lead.id || lead.leadId,
    leadNumber: lead.leadNumber,
    name: lead.name,
    mobileNumber: lead.mobileNumber,
    email: lead.email,
    status: lead.status,
    source: lead.source,
  }
}

function toLeadDetail(lead: any) {
  return {
    leadId: lead._id || lead.id || lead.leadId,
    leadNumber: lead.leadNumber,
    name: lead.name || '',
    mobileNumber: lead.mobileNumber,
    email: lead.email || '',
    source: lead.source,
    notes: lead.notes || lead.description || '',
    status: lead.status,
    gender: lead.gender,
    age: lead.age,
    dob: lead.dob,
    language: lead.language,
  }
}

/**
 * Run the editLead tool. `sessionId` is optional — if absent, the
 * pending-tool state cannot be persisted, but the lookup still works
 * (useful for one-shot calls outside of a copilot session, e.g. tests).
 */
export type EditLeadSearchBy = 'mobileNumber' | 'leadNumber'

export async function runEditLeadTool(
  args: { identifier?: string; searchBy?: EditLeadSearchBy },
  userProfile: UserProfile,
  sessionId?: mongoose.Types.ObjectId | null,
): Promise<EditLeadToolResult> {
  const identifier = args.identifier?.toString().trim()
  const explicitSearchBy: EditLeadSearchBy | undefined =
    args.searchBy === 'leadNumber' || args.searchBy === 'mobileNumber'
      ? args.searchBy
      : undefined

  // ─── CASE A: No identifier → ask the user ──────────────────────
  // Frontend renders the EditLeadIdentifier card with two choices:
  //   1) search by mobile number
  //   2) search by lead number
  // The card then re-invokes editLead with `identifier` + `searchBy`
  // set to whichever option the user picked.
  if (!identifier) {
    if (sessionId) {
      // Persist which lookup mode the user picked (if any) so the
      // next bare-number reply gets searched the right way.
      await CopilotSessionService.setPendingTool(sessionId, 'editLead', {
        searchBy: explicitSearchBy ?? null,
      })
    }
    return {
      toolName: 'editLead',
      cardType: 'LeadIdentifier',
      rawData: {
        title: 'Which lead would you like to edit?',
        description: 'Search by mobile number or lead number',
        buttonLabel: 'Search Lead',
        searchBy: explicitSearchBy ?? null,
      },
      message:
        'Which lead would you like to edit? You can look it up by mobile number or by lead number.',
    }
  }

  // ─── CASE B: Resolve identifier → search leads ─────────────────
  // Prefer the explicit choice from the frontend; fall back to a
  // simple heuristic only when the caller didn't specify.
  const heuristicLeadNumber = /^\d{1,7}$/.test(identifier)
  const searchBy: EditLeadSearchBy =
    explicitSearchBy ?? (heuristicLeadNumber ? 'leadNumber' : 'mobileNumber')

  let leads: any[] = []
  try {
    const result = await LeadService.Instance.getLeadList(
      {
        search: identifier,
        searchBy,
        limit: 10,
        skip: 0,
      } as any,
      userProfile,
    )
    leads = (result as any)?.rows || (result as any)?.data || []
  } catch (error: any) {
    logger.error(`[editLead] search failed (searchBy=${searchBy}): ${error.message}`)
    leads = []
  }

  // ─── CASE C: No match → re-prompt ──────────────────────────────
  if (leads.length === 0) {
    if (sessionId) {
      await CopilotSessionService.setPendingTool(sessionId, 'editLead')
    }
    return {
      toolName: 'editLead',
      cardType: 'LeadIdentifier',
      rawData: {
        title: 'Try again',
        description: 'Search by mobile number or lead number',
        buttonLabel: 'Search Lead',
      },
      message: `I couldn't find any lead matching "${identifier}". Please try another phone or lead number.`,
    }
  }

  // ─── CASE D: Multiple matches → selection list ─────────────────
  if (leads.length > 1) {
    if (sessionId) {
      await CopilotSessionService.setPendingTool(sessionId, 'editLead')
    }
    return {
      toolName: 'editLead',
      cardType: 'LeadSelectionList',
      rawData: {
        multipleMatches: true,
        leads: leads.map(toLeadSummary),
      },
      message: `I found ${leads.length} leads matching "${identifier}". Which one do you want to edit?`,
    }
  }

  // ─── CASE E: One match → fetch full detail, return form ────────
  const matched = leads[0]
  let fullLead: any = null
  try {
    fullLead = await LeadService.Instance.getLeadFullInfo(
      matched.referenceId || matched.mobileNumber,
      userProfile,
    )
  } catch (error: any) {
    logger.warn(`[editLead] getLeadFullInfo failed, falling back to list row: ${error.message}`)
    fullLead = matched
  }

  if (!fullLead) {
    return {
      toolName: 'editLead',
      cardType: 'MessageOnly',
      rawData: null,
      message: "Sorry, I couldn't load that lead's details. Please try again.",
    }
  }

  if (sessionId) {
    await CopilotSessionService.clearPendingTool(sessionId)
  }

  return {
    toolName: 'editLead',
    cardType: 'EditLeadForm',
    rawData: toLeadDetail(fullLead),
    message: 'Here are the lead details — edit any field and click Update.',
  }
}
