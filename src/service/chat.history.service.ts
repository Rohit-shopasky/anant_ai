import { IChatHistory } from '../typings'
import { isNil } from '../utils'
import { MongoChatHistoryRepository } from '@anantai/common'
import { LoggerProvider } from '../provider/logger.provider'
const loggerProvider = LoggerProvider.Instance
export class ChatHistoryService {
  private static instance: ChatHistoryService
  private readonly chatHistoryRepository: MongoChatHistoryRepository
  constructor() {
    this.chatHistoryRepository = new MongoChatHistoryRepository()
  }

  async getChatHistory(query: Record<string, any>, options = {}): Promise<IChatHistory[]> {
    try {
      const result = await this.chatHistoryRepository.getChatHistories(query, options)
      return result as any
    } catch (error: any) {
      loggerProvider.logger.error('getChatHistory_Error', { error: error.message, stack: error.stack, query })
      throw error
    }
  }

  async saveHistory(data: Omit<IChatHistory, 'id'>): Promise<void> {
    try {
      await this.chatHistoryRepository.saveChatHistory(data as any)
    } catch (error: any) {
      loggerProvider.logger.error('saveHistory_Error', { error: error.message, stack: error.stack })
      throw error
    }
  }

  public static get Instance() {
    try {
      if (isNil(this.instance)) this.instance = new this()

      return this.instance
    } catch (error: any) {
      loggerProvider.logger.error('Instance_Error', { error: error.message, stack: error.stack })
      throw error
    }
  }
}
