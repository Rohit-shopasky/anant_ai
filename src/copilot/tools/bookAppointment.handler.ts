/**
 * bookAppointment Tool Handler
 *
 * Multi-turn copilot flow for booking an appointment. Mirrors editLead's
 * structure: each turn returns a structured envelope { toolName, cardType,
 * rawData, message, persist } and the orchestrator routes the next turn
 * back through here via session.pendingTool.
 *
 * Steps (matches the spec doc):
 *   1   – LeadIdentifier card (no identifier yet)
 *   2   – Lookup lead by phone / lead number
 *   2.5 – Check for upcoming appointments → either AppointmentList confirm
 *         or BookAppointmentForm
 *   2.6 – Confirmation handler (yes/no after existing-appointment check)
 *   4   – Form submission (handleBookingAction): validate, idempotency
 *         check, save through AppointmentService.saveAppointments
 */

import mongoose from 'mongoose'
import moment from 'moment-timezone'
import {
  Appointment,
  MongoDoctorRepository,
  MongoLeadRepository,
  toObjectId,
} from '@anantai/common'
import { AppointmentService, LeadService } from '../../service'
import {
  AppointmentStatus,
  IAppointments,
  UserProfile,
} from '../../typings'
import { CopilotSessionService } from '../session.service'
import { LoggerProvider } from '../../provider'

const logger = LoggerProvider.Instance.logger

// ─── Types ─────────────────────────────────────────────────────────

export type BookingCardType =
  | 'LeadIdentifier'
  | 'LeadSelectionList'
  | 'BookAppointmentForm'
  | 'AppointmentList'
  | 'MessageOnly'

export interface BookAppointmentResult {
  toolName: 'bookAppointment'
  cardType: BookingCardType
  rawData: any
  message: string
  /** False for interactive prompts that shouldn't survive a refresh */
  persist: boolean
  success?: boolean
}

export type BookAppointmentSearchBy = 'mobileNumber' | 'leadNumber'

interface BookingPendingContext {
  searchBy?: BookAppointmentSearchBy | null
  lead?: BookingLeadSnapshot | null
}

interface BookingLeadSnapshot {
  leadId: string
  leadNumber?: number
  name: string
  mobileNumber: string
}

// Statuses that count as an "active future appointment" — anything that
// hasn't been completed, cancelled, or no-showed.
const ACTIVE_STATUSES: AppointmentStatus[] = [
  AppointmentStatus.PENDING,
  AppointmentStatus.IN_PROGRESS,
]

const ALLOWED_APPOINTMENT_MODES = new Set(['VIDEO_CALL', 'VOICE_CALL', 'WALK_IN'])

// In-memory rate-limit bucket for booking actions: 10 / minute / user.
// Keyed by userId — survives across /api/copilot and /api/copilot/test
// because the handler is a singleton in this process.
const bookingActionBuckets = new Map<string, { count: number; resetAt: number }>()
const BOOKING_RATE_LIMIT = 10
const BOOKING_RATE_WINDOW_MS = 60 * 1000

function checkBookingRateLimit(userId: string): boolean {
  const now = Date.now()
  const bucket = bookingActionBuckets.get(userId)
  if (!bucket || bucket.resetAt < now) {
    bookingActionBuckets.set(userId, { count: 1, resetAt: now + BOOKING_RATE_WINDOW_MS })
    return true
  }
  if (bucket.count >= BOOKING_RATE_LIMIT) return false
  bucket.count += 1
  return true
}

// ─── Helpers ───────────────────────────────────────────────────────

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

function toLeadSnapshot(lead: any): BookingLeadSnapshot {
  return {
    leadId: String(lead._id || lead.id || lead.leadId),
    leadNumber: lead.leadNumber,
    name: lead.name || '',
    mobileNumber: lead.mobileNumber,
  }
}

function formatApptDateForMessage(date: Date | string): string {
  return moment.tz(date, 'Asia/Kolkata').format('DD MMM YYYY [at] h:mm A')
}

function sanitizeDescription(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  // Strip angle-bracket HTML/JS tags and trim to 500 chars.
  return raw.replace(/<[^>]*>/g, '').trim().slice(0, 500)
}

function parseAffirmation(text: string): 'yes' | 'no' | 'unclear' {
  const t = text.trim().toLowerCase()
  if (!t) return 'unclear'
  if (/^(y|yes|yeah|yep|sure|ok|okay|book|book anyway|proceed|continue|confirm|go ahead)\b/.test(t)) return 'yes'
  if (/^(n|no|nope|cancel|stop|abort|don'?t|do not)\b/.test(t)) return 'no'
  return 'unclear'
}

/** Try to parse a copilot user message as a structured booking action. */
export function tryParseBookingAction(message: string): any | null {
  if (!message || typeof message !== 'string') return null
  const trimmed = message.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && parsed.action === 'bookAppointment') {
      return parsed
    }
  } catch {
    /* not JSON — ignore */
  }
  return null
}

/** Build a one-line readable summary of a booking payload (for chat history). */
export function summarizeBookingPayload(payload: any): string {
  const parts: string[] = ['Booking request:']
  if (payload?.doctorName) parts.push(`Dr. ${payload.doctorName}`)
  if (payload?.appointmentDate) {
    parts.push(formatApptDateForMessage(payload.appointmentDate))
  }
  if (payload?.appointmentMode) parts.push(`(${payload.appointmentMode})`)
  return parts.join(' ')
}

// ─── Step 1, 2, 2.5: identifier → lookup → existing-check ────────

export async function runBookAppointmentTool(
  args: { identifier?: string; searchBy?: BookAppointmentSearchBy },
  userProfile: UserProfile,
  sessionId?: mongoose.Types.ObjectId | null,
  pendingContext?: BookingPendingContext | null,
): Promise<BookAppointmentResult> {
  const identifier = args.identifier?.toString().trim()
  const explicitSearchBy: BookAppointmentSearchBy | undefined =
    args.searchBy === 'leadNumber' || args.searchBy === 'mobileNumber'
      ? args.searchBy
      : undefined
  const persistedSearchBy =
    pendingContext?.searchBy === 'leadNumber' || pendingContext?.searchBy === 'mobileNumber'
      ? pendingContext.searchBy
      : undefined

  // ─── Step 1: no identifier → ask for one ────────────────────────
  if (!identifier) {
    if (sessionId) {
      await CopilotSessionService.setPendingTool(sessionId, 'bookAppointment', {
        searchBy: explicitSearchBy ?? null,
      } as BookingPendingContext)
    }
    return {
      toolName: 'bookAppointment',
      cardType: 'LeadIdentifier',
      rawData: {
        title: 'Book appointment for which lead?',
        description: 'Search by mobile number or lead number',
        buttonLabel: 'Find Lead',
      },
      message: 'Sure — which lead should I book the appointment for?',
      persist: false,
    }
  }

  // ─── Step 2: lookup ──────────────────────────────────────────────
  const heuristicLeadNumber = /^\d{1,7}$/.test(identifier)
  const searchBy: BookAppointmentSearchBy =
    explicitSearchBy ?? persistedSearchBy ?? (heuristicLeadNumber ? 'leadNumber' : 'mobileNumber')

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
    logger.error(`[bookAppointment] lead lookup failed (searchBy=${searchBy}): ${error.message}`)
    leads = []
  }

  // ─── Step 2c: no match ──────────────────────────────────────────
  if (leads.length === 0) {
    if (sessionId) {
      await CopilotSessionService.setPendingTool(sessionId, 'bookAppointment', {
        searchBy: searchBy,
      } as BookingPendingContext)
    }
    return {
      toolName: 'bookAppointment',
      cardType: 'LeadIdentifier',
      rawData: {
        title: 'Try again',
        description: 'Search by mobile number or lead number',
        buttonLabel: 'Search',
      },
      message: `No lead found for "${identifier}". Please try another phone or lead number.`,
      persist: false,
    }
  }

  // ─── Step 2b: multiple matches → selection list ─────────────────
  if (leads.length > 1) {
    if (sessionId) {
      await CopilotSessionService.setPendingTool(sessionId, 'bookAppointment', {
        searchBy: searchBy,
      } as BookingPendingContext)
    }
    return {
      toolName: 'bookAppointment',
      cardType: 'LeadSelectionList',
      rawData: {
        multipleMatches: true,
        leads: leads.map(toLeadSummary),
      },
      message: `Found ${leads.length} leads matching "${identifier}". Which one do you want to book for?`,
      persist: false,
    }
  }

  // ─── Step 2.5: one match → check existing future appointments ──
  const lead = leads[0]
  const snapshot = toLeadSnapshot(lead)

  const upcoming = await findUpcomingAppointmentsForLead(snapshot.leadId, userProfile.orgId)

  if (upcoming.length > 0) {
    // Step 2.5a: has upcoming → ask for confirmation
    if (sessionId) {
      await CopilotSessionService.setPendingTool(sessionId, 'bookAppointmentConfirm', {
        lead: snapshot,
      } as BookingPendingContext)
    }
    const first = upcoming[0]
    const apptWhen = formatApptDateForMessage(first.startDate)
    const doctorBit = first.doctorName ? ` with Dr. ${first.doctorName}` : ''
    return {
      toolName: 'bookAppointment',
      cardType: 'AppointmentList',
      rawData: upcoming,
      message: `${snapshot.name || 'This lead'} already has an upcoming appointment${doctorBit} on ${apptWhen}. Do you want to book another one?`,
      persist: true,
    }
  }

  // Step 2.5b: no upcoming → render the form
  if (sessionId) {
    // Keep the lead in pending context but don't short-circuit on the
    // next turn — the form submission comes back as a JSON action and
    // is handled by handleBookingAction (intercept, not pendingTool).
    await CopilotSessionService.clearPendingTool(sessionId)
  }
  return {
    toolName: 'bookAppointment',
    cardType: 'BookAppointmentForm',
    rawData: { selectedLead: snapshot },
    message: `Found lead ${snapshot.name || snapshot.mobileNumber}. Please fill in the appointment details.`,
    persist: false,
  }
}

// ─── Step 2.6: yes/no after existing-appointment check ───────────

export async function runBookAppointmentConfirmTool(
  rawReply: string,
  userProfile: UserProfile,
  sessionId: mongoose.Types.ObjectId | null,
  pendingContext: BookingPendingContext | null,
): Promise<BookAppointmentResult> {
  const decision = parseAffirmation(rawReply || '')
  const lead = pendingContext?.lead

  // Stale state guard — pendingLead should always be present here.
  if (!lead) {
    if (sessionId) await CopilotSessionService.clearPendingTool(sessionId)
    return {
      toolName: 'bookAppointment',
      cardType: 'MessageOnly',
      rawData: null,
      message: "I lost track of which lead we were booking for — please start the booking again.",
      persist: true,
    }
  }

  if (decision === 'yes') {
    // Clear the confirm-state but keep the lead context wiped — the
    // form submission is JSON-intercepted, not pendingTool-routed.
    if (sessionId) await CopilotSessionService.clearPendingTool(sessionId)
    return {
      toolName: 'bookAppointment',
      cardType: 'BookAppointmentForm',
      rawData: { selectedLead: lead },
      message: 'Okay, please fill in the new appointment details.',
      persist: false,
    }
  }

  if (decision === 'no') {
    if (sessionId) await CopilotSessionService.clearPendingTool(sessionId)
    return {
      toolName: 'bookAppointment',
      cardType: 'MessageOnly',
      rawData: null,
      message: 'Okay, booking cancelled.',
      persist: true,
    }
  }

  // Unclear — re-prompt without losing state
  void userProfile
  return {
    toolName: 'bookAppointment',
    cardType: 'MessageOnly',
    rawData: null,
    message: 'Do you want to book another appointment for this lead? Please reply yes or no.',
    persist: false,
  }
}

// ─── Step 4: form submission (JSON action intercept) ─────────────

export async function handleBookingAction(
  payload: any,
  userProfile: UserProfile,
  sessionId?: mongoose.Types.ObjectId | null,
): Promise<BookAppointmentResult> {
  // Rate limit booking actions per user (10/min).
  if (!checkBookingRateLimit(String(userProfile.userId))) {
    return errorResponse('You are booking too quickly. Please wait a minute and try again.')
  }

  // 1. Required fields
  const required = ['leadId', 'doctorId', 'appointmentDate', 'appointmentType', 'appointmentMode']
  const missing = required.filter((f) => !payload?.[f])
  if (missing.length) {
    return errorResponse(`Missing fields: ${missing.join(', ')}`)
  }

  // 2. Enum / format validation
  const appointmentMode = String(payload.appointmentMode)
  if (!ALLOWED_APPOINTMENT_MODES.has(appointmentMode)) {
    return errorResponse(`Invalid appointment mode "${appointmentMode}".`)
  }
  const appointmentType = String(payload.appointmentType).trim()
  if (!appointmentType) {
    return errorResponse('Invalid appointment type.')
  }

  // 3. Date must be in the future
  const startDate = new Date(payload.appointmentDate)
  if (isNaN(startDate.getTime())) {
    return errorResponse('Invalid appointment date.')
  }
  if (startDate.getTime() <= Date.now()) {
    return errorResponse('Appointment date must be in the future.')
  }

  // duration in minutes (default 30)
  const durationMin = Number(payload.duration) > 0 ? Number(payload.duration) : 30
  const endDate = new Date(startDate.getTime() + durationMin * 60 * 1000)

  // 4. Lead must belong to the caller's org and not be deleted
  const leadRepo = new MongoLeadRepository()
  let leadDoc: any = null
  try {
    leadDoc = await leadRepo.getLead({
      _id: toObjectId(String(payload.leadId)),
      orgId: toObjectId(String(userProfile.orgId)),
      isDelete: false,
    } as any)
  } catch (error: any) {
    logger.warn(`[bookAppointment] lead lookup error: ${error.message}`)
  }
  if (!leadDoc) {
    return errorResponse('Lead not found or not accessible.')
  }

  // 5. Doctor must belong to the caller's org
  const doctorRepo = new MongoDoctorRepository()
  let doctorDoc: any = null
  try {
    doctorDoc = await doctorRepo.getDoctor({
      _id: toObjectId(String(payload.doctorId)),
      orgId: toObjectId(String(userProfile.orgId)),
    } as any)
  } catch (error: any) {
    logger.warn(`[bookAppointment] doctor lookup error: ${error.message}`)
  }
  if (!doctorDoc) {
    return errorResponse('Doctor not found or not accessible.')
  }

  const doctorName = String(payload.doctorName || doctorDoc.name || doctorDoc.userName || '')
  const description = sanitizeDescription(payload.description)

  // 6. Idempotency: same (user, lead, doctor, startDate) within 60s → return existing
  const existing = await Appointment.findOne({
    leadId: toObjectId(String(payload.leadId)),
    doctorId: toObjectId(String(payload.doctorId)),
    startDate,
    createdBy: toObjectId(String(userProfile.userId)),
    createdAt: { $gt: new Date(Date.now() - 60_000) },
  }).lean()
  if (existing) {
    return successResponse(existing as any, leadDoc, doctorName)
  }

  // 7. Save (AppointmentService.saveAppointments handles working-hours
  //    + overlap checks + transactional write internally).
  try {
    await AppointmentService.Instance.saveAppointments(
      {
        leadId: String(payload.leadId),
        doctorId: String(payload.doctorId),
        startDate,
        endDate,
        duration: durationMin,
        appointmentType,
        appointmentMode,
        description,
        orgId: String(userProfile.orgId),
        createdBy: String(userProfile.userId),
        updatedBy: String(userProfile.userId),
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any,
      userProfile,
    )
  } catch (error: any) {
    const reason = typeof error?.message === 'string' ? error.message : 'Unable to book appointment.'
    logger.error(`[bookAppointment] saveAppointments failed: ${reason}`)
    return errorResponse(reason)
  } finally {
    if (sessionId) {
      await CopilotSessionService.clearPendingTool(sessionId)
    }
  }

  // Look up the just-saved appointment so we can return it to the frontend.
  const saved = await Appointment.findOne({
    leadId: toObjectId(String(payload.leadId)),
    doctorId: toObjectId(String(payload.doctorId)),
    startDate,
    createdBy: toObjectId(String(userProfile.userId)),
  })
    .sort({ createdAt: -1 })
    .lean()

  return successResponse(saved as any, leadDoc, doctorName)
}

// ─── Helpers: existing-appointment query + envelopes ─────────────

async function findUpcomingAppointmentsForLead(
  leadId: string,
  orgId: string,
): Promise<any[]> {
  const now = new Date()
  try {
    const docs = await Appointment.aggregate([
      {
        $match: {
          leadId: toObjectId(leadId),
          orgId: toObjectId(orgId),
          status: { $in: ACTIVE_STATUSES },
          startDate: { $gte: now },
        },
      },
      { $sort: { startDate: 1 } },
      { $limit: 5 },
      {
        $lookup: {
          from: 'doctors',
          localField: 'doctorId',
          foreignField: '_id',
          as: 'doctor',
        },
      },
      { $unwind: { path: '$doctor', preserveNullAndEmptyArrays: true } },
      {
        $lookup: {
          from: 'leads',
          localField: 'leadId',
          foreignField: '_id',
          as: 'lead',
        },
      },
      { $unwind: { path: '$lead', preserveNullAndEmptyArrays: true } },
      {
        $project: {
          _id: 0,
          appointmentId: '$_id',
          leadId: 1,
          leadName: '$lead.name',
          doctorId: 1,
          doctorName: '$doctor.name',
          startDate: 1,
          endDate: 1,
          appointmentType: 1,
          appointmentMode: 1,
          status: 1,
          description: 1,
          orgId: 1,
        },
      },
    ])
    return docs
  } catch (error: any) {
    logger.error(`[bookAppointment] upcoming-appointments query failed: ${error.message}`)
    return []
  }
}

function successResponse(
  appointment: Partial<IAppointments> & { _id?: any },
  lead: any,
  doctorName: string,
): BookAppointmentResult {
  const start = appointment.startDate as any
  const apptWhen = start ? formatApptDateForMessage(start) : ''
  const leadName = lead?.name || ''
  const doctorBit = doctorName ? ` with Dr. ${doctorName}` : ''
  const message = leadName
    ? `Appointment booked successfully for ${leadName}${doctorBit} on ${apptWhen}.`
    : `Appointment booked successfully${doctorBit} on ${apptWhen}.`

  return {
    toolName: 'bookAppointment',
    cardType: 'AppointmentList',
    rawData: [
      {
        appointmentId: appointment._id || (appointment as any).appointmentId,
        leadId: lead?._id || (appointment as any).leadId,
        leadName,
        doctorId: (appointment as any).doctorId,
        doctorName,
        startDate: appointment.startDate,
        endDate: appointment.endDate,
        appointmentType: appointment.appointmentType,
        appointmentMode: appointment.appointmentMode,
        status: appointment.status || AppointmentStatus.PENDING,
        description: appointment.description || '',
        orgId: appointment.orgId,
      },
    ],
    message,
    persist: true,
    success: true,
  }
}

function errorResponse(reason: string): BookAppointmentResult {
  return {
    toolName: 'bookAppointment',
    cardType: 'MessageOnly',
    rawData: null,
    message: reason,
    persist: true,
    success: false,
  }
}
