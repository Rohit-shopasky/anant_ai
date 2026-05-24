import OpenAI from 'openai'
import { MedicalTools } from '../mcp/tools/medicalTools'
import { handleToolCall } from '../mcp/tools/handlers'
import { agentsConfig, envConfig } from '../config'
import { isNil } from 'lodash'
import { ChatHistoryService } from './chat.history.service'
import { ChatCompletionMessageParam } from 'openai/resources'
import { UserProfile } from '../typings'
import { getProperErrorMessage, paginate } from '../utils'
import { AxiosService } from './axios.service'
import { LoggerProvider } from '../provider'
import { TimezoneUtil } from '../utils/timezone.util'
import { OrganizationConfigurationService } from './organizationConfiguration.service'
import {
  consultationActionsSchema,
  ConsultationDomain,
  getConsultationPrompt,
} from './chat/consultation'

const loggerProvider = LoggerProvider.Instance

const client = new OpenAI({
  apiKey: envConfig.OPENAI_API_KEY,
})
export class ChatService {
  private static instance: ChatService
  async askLLM(query: string, userProfile: UserProfile) {
    try {
      const filter = {
        ...paginate({
          limit: 30,
          sortBy: 'createdAt',
          orderBy: 'DESC',
        }),
      }
      const history = await ChatHistoryService.Instance.getChatHistory(
        {
          userId: userProfile.userId,
        },
        filter,
      )
      const gptMessages: ChatCompletionMessageParam[] = history.map(h => ({
        role: h.role.toLowerCase() as 'user' | 'assistant' | 'system',
        content: h.message,
      }))

      gptMessages.push({ role: 'user', content: query })

      await ChatHistoryService.Instance.saveHistory({
        userId: userProfile.userId,
        message: query,
        role: 'USER',
        createdAt: TimezoneUtil.nowUTC(),
        updatedAt: TimezoneUtil.nowUTC(),
      })
      const response = await client.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: gptMessages,
        tools: MedicalTools as any,
      })

      const message = response.choices[0].message
      const toolCall = response.choices[0].message.tool_calls?.[0] as any

      if (toolCall) {
        const { name, arguments: args } = toolCall.function
        const parsedArgs = JSON.parse(args)

        let toolResult = ''
        try {
          toolResult = await handleToolCall(name, parsedArgs, userProfile)
        } catch (error: any) {
          loggerProvider.logger.error('askLLM_handleToolCall_Error', {
            error: error.message,
            stack: error.stack,
            userId: userProfile.userId,
            toolName: name,
          })
          toolResult = getProperErrorMessage(error)
        }

        const finalResponse = await client.chat.completions.create({
          model: 'gpt-4o-mini',
          messages: [
            { role: 'system', content: 'You are a hospital assistant chatbot.' },
            { role: 'user', content: query },
            message,
            { role: 'tool', tool_call_id: toolCall.id, content: JSON.stringify(toolResult) },
          ],
        })

        const assistantMessage = finalResponse.choices[0].message.content ?? ''
        await ChatHistoryService.Instance.saveHistory({
          userId: userProfile.userId,
          message: assistantMessage,
          role: 'ASSISTANT',
          createdAt: TimezoneUtil.nowUTC(),
          updatedAt: TimezoneUtil.nowUTC(),
        })

        return assistantMessage
      }

      const assistantMessage = message.content ?? ''
      await ChatHistoryService.Instance.saveHistory({
        userId: userProfile.userId,
        message: assistantMessage,
        role: 'ASSISTANT',
        createdAt: TimezoneUtil.nowUTC(),
        updatedAt: TimezoneUtil.nowUTC(),
      })

      return assistantMessage
    } catch (error: any) {
      loggerProvider.logger.error('askLLM_Error', {
        error: error.message,
        stack: error.stack,
        userId: userProfile.userId,
        query,
      })
      throw error
    }
  }

  async askToAgents(query: string, userProfile: UserProfile) {
    try {
      const data = await AxiosService.Instance.post(
        agentsConfig.agentUrl,
        {
          input: query,
          orgId: userProfile.orgId,
          user_id: userProfile.userId,
          roles: userProfile.roles,
          userId: userProfile.userId,
        },
        {},
      )
      return data.output ?? data
    } catch (error: any) {
      loggerProvider.logger.error('askToAgents_Error', {
        error: error.message,
        stack: error.stack,
        userId: userProfile.userId,
        query,
      })
      throw error
    }
  }

  async summarizeWithAgents(content: string, userProfile: UserProfile): Promise<string> {
    try {
      const data = await AxiosService.Instance.post(
        agentsConfig.agentUrl,
        {
          input: content,
          orgId: userProfile.orgId,
          user_id: userProfile.userId,
          roles: userProfile.roles,
          userId: userProfile.userId,
        },
        {},
      )
      return data.output ?? data
    } catch (error: any) {
      loggerProvider.logger.error('summarizeWithAgents_Error', {
        error: error.message,
        stack: error.stack,
        userId: userProfile.userId,
      })
      throw error
    }
  }

  /**
   * Parse a Dr Consultation note into a structured JSON envelope of follow-up
   * actions: tasks, appointments, and report requests. The doctor reviews the
   * envelope in the AI preview pane and edits/commits — the LLM only proposes.
   *
   * Implementation notes:
   *
   * - **Structured output, not tool-calling.** We use `response_format: json_schema`
   *   with `strict: true` so the response is guaranteed to match the shape. Tool
   *   calling would add a round-trip and let the model decide WHICH tool to
   *   invoke; here we always want the same shape, so the schema-constrained
   *   completion is simpler and cheaper.
   * - **Few-shot examples drive recall.** The naive prompt was too conservative
   *   ("@Name please do X" notes returned empty arrays). The examples below
   *   anchor the model on common phrasings (mentions, relative dates, "create
   *   reports") so it stops defaulting to "no actionable items".
   * - **Mention tokens** look like `@[Display Name](userId)`. The userId becomes
   *   `assignToUserId` (tasks) or `doctorId` (appointments) when the surrounding
   *   text implies an assignment.
   * - **Date resolution.** `today` + `timezone` let "next Monday" resolve to the
   *   right calendar day. Every appointment is forced to carry the patient's id
   *   because AppointmentService requires it.
   */
  async extractConsultationActions(input: {
    note: string
    visibility: 'PUBLIC' | 'PRIVATE'
    today: string // ISO 8601
    timezone: string
    patientId: string
    orgId: string // required — we read the OpenAI key from org configuration
    patientContext?: string // free-form summary (gender, current treatment stage, etc.)
    domain?: ConsultationDomain // optional vertical override; defaults to IVF
  }): Promise<{
    tasks: Array<{
      title: string
      description?: string
      assignToUserId?: string
      dueDate?: string
      category?: string
      priority?: number
    }>
    appointments: Array<{
      patientId: string
      doctorId?: string
      appointmentDate: string
      duration?: number
      appointmentType?: string
      description?: string
    }>
    reportRequests: Array<{
      reportType: string
      dueDate?: string
      instructions?: string
    }>
    summary: string
  }> {
    const systemPrompt = getConsultationPrompt(input.domain, {
      today: input.today,
      timezone: input.timezone,
      patientId: input.patientId,
    })

    const userPrompt = [
      input.patientContext ? `Patient context: ${input.patientContext}` : '',
      `Visibility: ${input.visibility}`,
      'Note:',
      input.note || '(empty)',
    ].filter(Boolean).join('\n')

    try {
      // OpenAI key is per-org (stored in organization_configurations.openaiApiKey).
      // We don't fall back to envConfig.OPENAI_API_KEY for the consultation
      // extractor — orgs that haven't configured a key get an empty extraction
      // and a warning log, not a silent shared-account billing surprise.
      const orgConfig = await OrganizationConfigurationService.Instance
        .getOrganizationConfiguration(input.orgId) as any
      const apiKey = orgConfig?.openaiApiKey
      if (!apiKey) {
        loggerProvider.logger.warn('extractConsultationActions_NoOrgKey', {
          orgId: input.orgId,
          patientId: input.patientId,
        })
        return { tasks: [], appointments: [], reportRequests: [], summary: '' }
      }
      const orgClient = new OpenAI({ apiKey })
      const completion = await orgClient.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: { name: 'consultation_actions', schema: consultationActionsSchema, strict: true },
        } as any,
      })
      const raw = completion.choices[0]?.message?.content || '{}'
      const parsed = JSON.parse(raw)
      const result = {
        tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
        appointments: Array.isArray(parsed.appointments) ? parsed.appointments : [],
        reportRequests: Array.isArray(parsed.reportRequests) ? parsed.reportRequests : [],
        summary: typeof parsed.summary === 'string' ? parsed.summary : '',
      }
      // Helpful in dev to confirm the model is actually returning items. Counts
      // only — we never log the raw notes (PII).
      loggerProvider.logger.info('extractConsultationActions_OK', {
        patientId: input.patientId,
        visibility: input.visibility,
        taskCount: result.tasks.length,
        apptCount: result.appointments.length,
        reportCount: result.reportRequests.length,
      })
      return result
    } catch (error: any) {
      loggerProvider.logger.error('extractConsultationActions_Error', {
        error: error.message,
        stack: error.stack,
        patientId: input.patientId,
      })
      // Return an empty envelope rather than failing the consultation save —
      // the doctor's notes are persisted regardless; the AI panel just stays empty.
      return { tasks: [], appointments: [], reportRequests: [], summary: '' }
    }
  }

  async summarizeWithLLM(content: string): Promise<string> {
    try {
      const completion = await client.chat.completions.create({
        model: 'gpt-4.1',
        messages: [
          {
            role: 'system',
            content: 'You are a medical assistant AI. Summarize medical reports clearly and concisely for doctors.',
          },
          {
            role: 'user',
            content: `Here is a patient report text:\n\n${content}\n\nPlease provide a concise summary with key findings, diagnoses, and next steps if mentioned.`,
          },
        ],
      })

      return completion.choices[0].message.content || 'Summary not available'
    } catch (error: any) {
      loggerProvider.logger.error('summarizeWithLLM_Error', {
        error: error.message,
        stack: error.stack,
      })
      throw error
    }
  }

  public static get Instance() {
    if (isNil(this.instance)) this.instance = new this()
    return this.instance
  }
}
