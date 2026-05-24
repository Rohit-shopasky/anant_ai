/**
 * Shared Extraction Utilities for Copilot Agents
 *
 * Extracts structured data (IDs, names, dates, phone numbers) from
 * natural language user messages. Used by all domain agents.
 */

/** Extract patient ID from message (e.g. "patient 123", "patient id: 456", "#789") */
export function extractPatientId(message: string): number | null {
  const match =
    message.match(/\bpatient\s*(?:id\s*[:=]?\s*)?(\d+)\b/i) ||
    message.match(/\b(?:id|patientid)\s*[:=]?\s*(\d+)\b/i) ||
    message.match(/\b#(\d+)\b/)
  return match ? parseInt(match[1], 10) : null
}

/**
 * Extract patient name from message with blocklist filtering.
 * Tries multiple patterns in priority order - first match wins.
 */
export function extractPatientName(message: string): string | null {
  const blocklist = new Set([
    'me', 'my', 'all', 'the', 'details', 'info', 'data', 'list', 'reports',
    'report', 'history', 'records', 'results', 'lab', 'patient', 'patients',
    'new', 'old', 'today', 'this', 'that', 'id', 'mobile', 'number',
    'with', 'named', 'name', 'called', 'of', 'from', 'by', 'a', 'an', 'for',
  ])

  const patterns = [
    /\bnamed?\s+(.+)/i,
    /\bcalled\s+(.+)/i,
    /\bpatient\s+(.+)/i,
    /\bfor\s+(.+)/i,
    /\b(?:find|show|search|about)\s+(.+)/i,
  ]

  for (const pattern of patterns) {
    const match = message.match(pattern)
    if (match) {
      const remaining = match[1].trim()
      const words = remaining.split(/\s+/)
      const nameWords = words.filter(w => !blocklist.has(w.toLowerCase()) && !/^\d+$/.test(w))
      if (nameWords.length > 0) return nameWords.join(' ')
    }
  }

  return null
}

/** Extract mobile number (10-13 digits, supports with/without country code) */
export function extractMobileNumber(message: string): string | null {
  const match = message.match(/\b(\d{10,13})\b/)
  return match ? match[1] : null
}

/** Extract doctor name (e.g. "doctor sharma", "dr. patel") */
export function extractDoctorName(message: string): string | null {
  const nameMatch = message.match(/(?:doctor|dr\.?)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/i)
  return nameMatch ? nameMatch[1] : null
}

/** Extract date from message (various formats) and convert to ISO format */
export function extractDate(message: string): string | null {
  // ISO format: 2026-02-17
  const isoMatch = message.match(/\b(\d{4}-\d{2}-\d{2})\b/)
  if (isoMatch) return isoMatch[1]

  // DD/MM/YYYY or DD-MM-YYYY format: 17/02/2026, 17-02-2026
  const ddmmyyyyMatch = message.match(/\b(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})\b/)
  if (ddmmyyyyMatch) {
    const day = ddmmyyyyMatch[1].padStart(2, '0')
    const month = ddmmyyyyMatch[2].padStart(2, '0')
    const year = ddmmyyyyMatch[3]
    return `${year}-${month}-${day}`
  }

  // MM/DD/YYYY format (US style) - less common, only if month <= 12 and day > 12
  // Skip this to avoid confusion - DD/MM/YYYY is more common in India

  // "17 Feb 2026", "Feb 17, 2026", "February 17 2026"
  const monthNames: Record<string, string> = {
    jan: '01', january: '01',
    feb: '02', february: '02',
    mar: '03', march: '03',
    apr: '04', april: '04',
    may: '05',
    jun: '06', june: '06',
    jul: '07', july: '07',
    aug: '08', august: '08',
    sep: '09', september: '09',
    oct: '10', october: '10',
    nov: '11', november: '11',
    dec: '12', december: '12',
  }

  // "17 Feb 2026" or "17th Feb 2026"
  const dayMonthYear = message.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{4})\b/i)
  if (dayMonthYear) {
    const day = dayMonthYear[1].padStart(2, '0')
    const month = monthNames[dayMonthYear[2].toLowerCase()]
    const year = dayMonthYear[3]
    return `${year}-${month}-${day}`
  }

  // "Feb 17, 2026" or "February 17 2026"
  const monthDayYear = message.match(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/i)
  if (monthDayYear) {
    const month = monthNames[monthDayYear[1].toLowerCase()]
    const day = monthDayYear[2].padStart(2, '0')
    const year = monthDayYear[3]
    return `${year}-${month}-${day}`
  }

  // "today" (including common misspellings)
  if (/\b(today|todays|2day)\b/i.test(message)) return new Date().toISOString().split('T')[0]

  // "tomorrow" (including common misspellings: tommorow, tomorow, tommorrow, tmrw)
  if (/\b(tomorrow|tommorow|tomorow|tommorrow|tmrw|2morrow)\b/i.test(message)) {
    const d = new Date()
    d.setDate(d.getDate() + 1)
    return d.toISOString().split('T')[0]
  }

  // "yesterday" (including common misspellings)
  if (/\b(yesterday|yestarday|ysterday)\b/i.test(message)) {
    const d = new Date()
    d.setDate(d.getDate() - 1)
    return d.toISOString().split('T')[0]
  }

  return null
}

/** Extract reference ID (e.g. "reference id: ABC123", "ref no 456") */
export function extractReferenceId(message: string): string | null {
  const refMatch =
    message.match(/\breference\s*(?:id)?\s*[:=]?\s*(\S+)/i) ||
    message.match(/\bref\s*(?:id|no|number)?\s*[:=]?\s*(\S+)/i)
  return refMatch ? refMatch[1] : null
}

/** Extract lead ID (e.g. "lead id 158", "id 223", "lead 158") */
export function extractLeadId(message: string): number | null {
  const match =
    message.match(/\blead\s*(?:id\s*[:=]?\s*)?(\d+)\b/i) ||
    message.match(/\b(?:id|leadid)\s*[:=]?\s*(\d+)\b/i) ||
    message.match(/\bwith\s+id\s+(\d+)\b/i) ||
    message.match(/\bof\s+id\s+(\d+)\b/i)
  return match ? parseInt(match[1], 10) : null
}

/** Extract lead name (e.g. "lead named John", "lead of Priya", "find laxman") */
export function extractLeadName(message: string): string | null {
  const blocklist = new Set([
    'me', 'my', 'all', 'the', 'details', 'info', 'data', 'list', 'id',
    'new', 'old', 'today', 'this', 'that', 'from', 'with', 'full',
  ])

  const patterns = [
    /\blead\s+(?:named?|called|of)\s+([a-zA-Z]+(?:\s+[a-zA-Z]+)?)/i,
    /\b(?:named?|called)\s+([a-zA-Z]+(?:\s+[a-zA-Z]+)?)/i,
    /\blead\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/,
    /\b(?:find|show|search|about|for)\s+lead\s+([a-zA-Z]+)/i,
  ]

  for (const pattern of patterns) {
    const match = message.match(pattern)
    if (match) {
      const name = match[1].trim()
      if (!blocklist.has(name.toLowerCase()) && !/^\d+$/.test(name)) {
        return name
      }
    }
  }

  return null
}

/** Extract lead status (e.g. "new leads", "follow up", "converted") */
export function extractStatus(message: string): string | null {
  const lowerMsg = message.toLowerCase()
  const statuses = ['new', 'follow_up', 'converted', 'dropped', 'deactivated']
  for (const status of statuses) {
    if (lowerMsg.includes(status.replace('_', ' ')) || lowerMsg.includes(status)) {
      return status.toUpperCase()
    }
  }
  return null
}

/**
 * Extract a lead identifier (mobile number or lead number) from a free-form
 * user reply. Used to interpret follow-up replies in multi-turn flows where
 * the user may have:
 *   - typed a bare number  ("919824501520", "217")
 *   - clicked a selection-list row that sends "Show lead details of <name> <phone>"
 *   - prefixed it with words ("call 919...", "lead 217")
 * Returns the raw identifier string (caller decides searchBy).
 */
export function extractIdentifier(query: string): string | null {
  if (!query) return null
  const trimmed = query.trim()
  // Bare phone number (10–15 digits, optional +).
  const phone = trimmed.match(/\b(\+?\d{10,15})\b/)
  if (phone) return phone[1].replace(/^\+/, '')
  // Bare lead number (1–6 digits with no surrounding text).
  if (/^\d{1,6}$/.test(trimmed)) return trimmed
  // "lead 217" / "lead number 217" / "id 217"
  const leadNumWithLabel = trimmed.match(/\b(?:lead(?:\s+number)?|id)\s+(\d{1,6})\b/i)
  if (leadNumWithLabel) return leadNumWithLabel[1]
  return null
}

/**
 * Heuristic guard: does this user message look like a *fresh* intent
 * (e.g. "show all leads") rather than a continuation of the current
 * pending multi-turn flow ("919824501520")? If true, the orchestrator
 * should clear pending state and let the LLM re-route.
 *
 * Returns true for things that clearly start a new task. Returns false
 * for plausible identifier replies (bare phone / lead number) so we
 * don't break existing multi-turn flows.
 */
const FRESH_INTENT_PREFIXES = [
  'show', 'list', 'all', 'add', 'create', 'new', 'edit', 'update',
  'book', 'schedule', 'cancel', 'reschedule',
  'find', 'search', 'get', 'fetch', 'display', 'provide',
  'lead details', 'patient', 'task', 'tasks', 'report', 'export',
  'download', 'whatsapp', 'history', 'help',
  'how many', "what's", "what is", 'count', 'today', 'tomorrow',
]

export function looksLikeFreshIntent(input: string): boolean {
  const s = (input || '').trim().toLowerCase()
  if (!s) return false

  // A bare identifier reply (phone or lead number) is NOT a fresh intent —
  // it's the answer to the pending prompt.
  const cleaned = s.replace(/[\s\-+]/g, '')
  if (/^\d{7,15}$/.test(cleaned)) return false
  if (/^\d{1,6}$/.test(cleaned)) return false

  // Selection-list clicks send "Show lead details of <name> <phone>" —
  // these embed an identifier but they're follow-ups to the multi-turn
  // flow, so we route them as identifier replies (extractIdentifier
  // handles parsing), not as fresh intents.
  if (/^show lead details of\b/i.test(s) && /\b\d{10,15}\b/.test(s)) {
    return false
  }

  // Yes/no replies belong to confirmation flows, not fresh intents.
  if (/^(y|yes|yeah|yep|sure|ok|okay|book|n|no|nope|cancel|stop)\b/.test(s)) {
    return false
  }

  // JSON action payloads aren't natural-language intents — handled by
  // the JSON intercept upstream; treat as not a fresh intent here.
  if (s.startsWith('{')) return false

  for (const prefix of FRESH_INTENT_PREFIXES) {
    if (s === prefix || s.startsWith(prefix + ' ')) return true
  }

  // Anything that's longer than ~20 chars and isn't a bare identifier or
  // confirmation is most likely a fresh natural-language query.
  if (s.length > 20) return true

  return false
}

/** Extract lead source (e.g. "whatsapp leads", "walk in") */
export function extractSource(message: string): string | null {
  const lowerMsg = message.toLowerCase()
  const sourceMap: Record<string, string> = {
    'walk in': 'WALK_IN',
    'walk-in': 'WALK_IN',
    'walkin': 'WALK_IN',
    'whatsapp': 'WHATSAPP',
    'website': 'WEBSITE',
    'call': 'CALL',
    'referral': 'REFERRAL',
    'social media': 'SOCIAL_MEDIA',
    'instagram': 'INSTAGRAM',
    'facebook': 'FACEBOOK',
    'other': 'OTHER',
  }
  for (const [keyword, source] of Object.entries(sourceMap)) {
    if (lowerMsg.includes(keyword)) return source
  }
  return null
}
