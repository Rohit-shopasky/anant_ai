import { IsEnum, IsNotEmpty, IsNumber, IsOptional, IsString } from 'class-validator'
import { TemplateName } from '../typings'
import { CleanOptional } from '../decorators'

export class AssignDoctorDto {
  @IsString()
  @IsNotEmpty()
  public doctorId!: string
}

export class SendPatientEmailDto {
  @IsEnum(TemplateName)
  @IsNotEmpty()
  public emailTemplate!: TemplateName

  @IsString()
  @IsNotEmpty()
  public subject!: string

  @IsString()
  @IsNotEmpty()
  public body!: string
}

export class SendPatientReminderDto {
  @IsString()
  @IsNotEmpty()
  public message!: string

  @IsString()
  @IsOptional()
  @CleanOptional()
  public reminderType?: string
}

export class GetReportUploadUrlDto {
  @IsString()
  @IsNotEmpty()
  public fileName!: string

  @IsString()
  @IsNotEmpty()
  public contentType!: string

  @IsString()
  @IsOptional()
  @CleanOptional()
  public reportType?: string

  @IsString()
  @IsOptional()
  @CleanOptional()
  public description?: string
}

export class ConfirmReportUploadDto {
  @IsString()
  @IsNotEmpty()
  public keyId!: string

  @IsString()
  @IsNotEmpty()
  public reportType!: string

  @IsString()
  @IsOptional()
  @CleanOptional()
  public description?: string

  @IsString()
  @IsOptional()
  @CleanOptional()
  public doctorId?: string

  @IsString()
  @IsOptional()
  @CleanOptional()
  public timelineId?: string

  @IsString()
  @IsOptional()
  @CleanOptional()
  public fileName?: string

  @IsString()
  @IsOptional()
  @CleanOptional()
  public reportDate?: string

  @IsString()
  @IsOptional()
  @CleanOptional()
  public activityId?: string

  @IsString()
  @IsOptional()
  @CleanOptional()
  public visitId?: string

  @IsString()
  @IsOptional()
  @CleanOptional()
  public taskId?: string

  @IsEnum(['public', 'private'])
  @IsOptional()
  @CleanOptional()
  public visibility?: 'public' | 'private'
}

export class PatientPaginationQuery {
  @IsOptional()
  @CleanOptional()
  @IsNumber()
  page?: number

  @IsOptional()
  @CleanOptional()
  @IsNumber()
  limit?: number

  @IsOptional()
  @CleanOptional()
  @IsString()
  search?: string
}

export class PatientListQueryDto {
  @IsOptional()
  @CleanOptional()
  @IsNumber()
  skip?: number

  @IsOptional()
  @CleanOptional()
  @IsNumber()
  limit?: number

  @IsOptional()
  @CleanOptional()
  @IsString()
  orderBy?: string

  @IsOptional()
  @CleanOptional()
  @IsString()
  sortBy?: string

  @IsOptional()
  @CleanOptional()
  @IsString()
  search?: string

  @IsOptional()
  @CleanOptional()
  @IsString()
  stage?: string

  @IsOptional()
  @CleanOptional()
  @IsString()
  gender?: string

  @IsOptional()
  @CleanOptional()
  @IsString()
  maritalStatus?: string

  @IsOptional()
  @CleanOptional()
  @IsString()
  assignDoctorId?: string

  @IsOptional()
  @CleanOptional()
  @IsString()
  source?: string

  // Exact-match lookup by the human-friendly patient number (auto-incremented per org).
  // Lets the FE Patient-ID search resolve "45" → patient document → _id without
  // sending raw numbers into ObjectId-typed filters elsewhere (e.g. /api/task?patientId=).
  @IsOptional()
  @CleanOptional()
  @IsNumber()
  patientNumber?: number
}
