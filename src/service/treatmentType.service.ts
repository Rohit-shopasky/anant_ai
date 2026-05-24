import { UserProfile } from '../typings'
import { ITreatmentType, toObjectId } from '@anantai/common'
import { isNil, badRequest } from '../utils'
import { MongoTreatmentTypeRepository } from '@anantai/common'
import { CreateTreatmentTypeDto, TreatmentTypeQueryDto } from '../dto'
import { LoggerProvider } from '../provider/logger.provider'

const loggerProvider = LoggerProvider.Instance

export class TreatmentTypeService {
  private static instance: TreatmentTypeService
  private readonly treatmentTypeRepository: MongoTreatmentTypeRepository

  constructor() {
    this.treatmentTypeRepository = new MongoTreatmentTypeRepository()
  }

  public static get Instance(): TreatmentTypeService {
    try {
      if (isNil(this.instance)) this.instance = new this()
      return this.instance
    } catch (error: any) {
      loggerProvider.logger.error('Instance_Error', { error: error.message, stack: error.stack })
      throw error
    }
  }

  async createTreatmentType(
    data: CreateTreatmentTypeDto,
    userProfile: UserProfile
  ): Promise<ITreatmentType> {
    try {
      const existing = await this.treatmentTypeRepository.getTreatmentType({
        orgId: toObjectId(userProfile.orgId),
        code: data.code,
        isDelete: false,
      })

      if (existing) {
        throw badRequest(`Treatment type with code '${data.code}' already exists`)
      }

      const result = await this.treatmentTypeRepository.saveTreatmentType({
        name: data.name,
        code: data.code,
        description: data.description,
        stages: data.stages || [],
        maxCycles: data.maxCycles,
        orgId: toObjectId(userProfile.orgId),
        isActive: true,
        isDelete: false,
        createdBy: toObjectId(userProfile.userId),
        updatedBy: toObjectId(userProfile.userId),
      } as any)

      return result
    } catch (error: any) {
      loggerProvider.logger.error('createTreatmentType_Error', {
        error: error.message,
        stack: error.stack,
        orgId: userProfile.orgId,
      })
      throw error
    }
  }

  async getTreatmentTypes(
    orgId: string,
    query: TreatmentTypeQueryDto
  ): Promise<{ data: ITreatmentType[]; total: number }> {
    try {
      const filter: Record<string, any> = {
        orgId: toObjectId(orgId),
        isDelete: false,
      }

      if (!isNil(query.isActive)) {
        filter.isActive = query.isActive
      }

      if (query.search) {
        filter.$or = [
          { name: { $regex: query.search, $options: 'i' } },
          { code: { $regex: query.search, $options: 'i' } },
        ]
      }

      const total = await this.treatmentTypeRepository.countDocuments(filter)
      const data = await this.treatmentTypeRepository.getTreatmentTypes(filter, {
        sort: { createdAt: -1 },
        skip: query.offset,
        limit: query.limit,
      })

      return { data, total }
    } catch (error: any) {
      loggerProvider.logger.error('getTreatmentTypes_Error', {
        error: error.message,
        stack: error.stack,
        orgId,
      })
      throw error
    }
  }

  async getTreatmentTypeById(
    id: string,
    orgId: string
  ): Promise<ITreatmentType | null> {
    try {
      return await this.treatmentTypeRepository.getTreatmentType({
        _id: toObjectId(id),
        orgId: toObjectId(orgId),
        isDelete: false,
      })
    } catch (error: any) {
      loggerProvider.logger.error('getTreatmentTypeById_Error', {
        error: error.message,
        stack: error.stack,
        id,
        orgId,
      })
      throw error
    }
  }
}
