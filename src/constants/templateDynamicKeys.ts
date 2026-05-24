/**
 * Source-of-truth mapping: WhatsApp template type → list of dynamic variable keys
 * the backend populates at send time. Used by the SuperAdmin UI to offer admins a
 * predictable dropdown of keys when authoring components — no manual typos.
 *
 * Naming rules (kept consistent across all senders):
 *   - leadName              the lead/patient's display name (source: IAppointmentUserInfo.username or lead.name)
 *   - mobileNumber          the recipient's phone number
 *   - doctorName            the assigned doctor's name
 *   - actionStatus          the action verb passed to the sender ("Confirm" | "Reschedule" | "Cancel")
 *   - appointmentStatus     the appointment.status enum value ("SCHEDULED" | "CONFIRMED" | "CANCELLED" | "COMPLETED" | ...)
 *   - appointmentType       e.g. "Consultation", "Follow-up", custom org types
 *   - appointmentDate       formatted date string
 *   - appointmentTime       formatted time string
 *   - leadId                the lead's _id (used for URL buttons that need a row identifier)
 *   - insuranceProvider     for email/welcome templates that include payer info
 *   - organizationAddress   resolved org address text
 *   - caller, purpose, time CALL_ALERT-specific keys (kept aligned with CallAlertBodyDto)
 *
 * Keep this aligned with the call sites in:
 *   - src/service/appointment.service.ts (sendAppointmentConfirmationToPatient/Doctor,
 *     sendMissedAppointmentToPatient, sendPostAppointmentFeedback,
 *     sendAppointmentReminderToPatient, sendAddressToUser)
 *   - src/service/lead.service.ts (welcome message senders)
 *   - src/service/social.service.ts (sendTemplateMessageToUser, sendTemplateByReference,
 *     saveMessageAndCreateLead welcome, FB leadgen welcome)
 */

export const TEMPLATE_DYNAMIC_KEYS: Record<string, string[]> = {
  // Lead / onboarding flows
  WELCOME_MESSAGE: ['leadName', 'insuranceProvider'],
  SEND_EMAIL_WELCOME_TEMPLATE: ['leadName', 'insuranceProvider'],

  // Doctor's appointment confirmation (uses both actionStatus AND appointmentStatus)
  DR_APPOINTMENT_CONFIRMATION_MESSAGE: [
    'doctorName',
    'leadName',
    'mobileNumber',
    'actionStatus',
    'appointmentStatus',
    'appointmentType',
    'appointmentDate',
    'appointmentTime',
    'leadId',
    'meetingLink',
  ],

  // Patient-facing appointment templates. `meetingLink` resolves to the Jitsi
  // link when the appointment mode is VIDEO_CALL / VOICE_CALL; empty otherwise.
  BOOK_APPOINTMENT: [
    'leadName',
    'appointmentStatus',
    'appointmentType',
    'appointmentDate',
    'appointmentTime',
    'meetingLink',
  ],
  CANCEL_APPOINTMENT: [
    'leadName',
    'appointmentStatus',
    'appointmentType',
    'appointmentDate',
    'appointmentTime',
  ],
  APPOINTMENT_REMINDER: [
    'leadName',
    'doctorName',
    'appointmentType',
    'appointmentDate',
    'appointmentTime',
    'meetingLink',
  ],
  MISSED_APPOINTMENT: [
    'leadName',
    'appointmentType',
    'appointmentDate',
    'appointmentTime',
  ],
  FOLLOW_UP_REMINDER: ['leadName'],

  // Address / location
  SEND_ADDRESS: ['leadName', 'organizationAddress'],

  // Feedback
  FEEDBACK_WHATSAPP: ['leadName'],

  // Notifications & alerts
  CALL_ALERT: ['caller', 'name', 'purpose', 'time'],
  SEND_USER_NOTIFICATION_BY_ADMIN: ['leadName'],
}

export function getTemplateDynamicKeys(templateType: string | undefined | null): string[] {
  if (!templateType) return []
  return TEMPLATE_DYNAMIC_KEYS[templateType] ?? []
}
