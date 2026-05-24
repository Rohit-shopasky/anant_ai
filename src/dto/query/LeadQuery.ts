import { IsOptional, IsString, IsEnum, IsInt, Min, IsBoolean, IsDateString } from 'class-validator'
import { LeadSource, LeadStatus, SortingOrder } from '../../typings'
import { CleanOptional } from '../../decorators'

export class LeadQuery {
  @IsOptional()
  @CleanOptional()
  @IsInt()
  @Min(0)
  skip?: number

  @IsOptional()
  @CleanOptional()
  @IsInt()
  @Min(1)
  limit: number = 25


  @IsOptional()
  @CleanOptional()
  @IsInt()
  @Min(0)
  pageNumber: number=0

  @IsOptional()
  @CleanOptional()
  @IsString()
  @IsEnum(SortingOrder, {
    message: 'OrderBy can only be ASC or DESC',
  })
  orderBy?: string = SortingOrder.DESC

  @IsOptional()
  @CleanOptional()
  @IsString()
  sortBy?: string = 'createdAt'

  @IsOptional()
  @CleanOptional()
  @IsString()
  search?: string

   @IsOptional()
  @CleanOptional()
  @IsString()
  searchBy?: string

  @IsOptional()
  @CleanOptional()
  @IsString()
  referenceId?: string

  @IsOptional()
  @CleanOptional()
  @IsBoolean()
  alreadyCalled?: boolean

  @IsOptional()
  @CleanOptional()
  @IsBoolean()
  requiredFollowup?: boolean

  @IsOptional()
  @CleanOptional()
  @IsEnum(LeadStatus, {
    message: 'Status should be valid like NEW, NOT_PICKUP, NOT_INTERESTED, FOLLOW_UP, CONVERTED, DROPPED, DEACTIVATED',
  })
  status?: string

  @IsOptional()
  @CleanOptional()
  @IsEnum(LeadSource, {
    message: 'Source should be valid like WALK_IN, CALL, WEBSITE, REFERRAL, SOCIAL_MEDIA, OTHER',
  })
  public source?: LeadSource

  @IsOptional()
  @CleanOptional()
  @IsString()
  adId?: string

  @IsOptional()
  @CleanOptional()
  @IsString()
  assignUserId?: string

  @IsOptional()
  @CleanOptional()
  @IsBoolean()
  unreadMessages?: boolean

  @IsOptional()
  @CleanOptional()
  @IsBoolean()
  hasMissedCall?: boolean

  @IsOptional()
  @CleanOptional()
  @IsBoolean()
  isOverdue?: boolean

  @IsOptional()
  @CleanOptional()
  @IsBoolean()
  todayFollowUp?: boolean

  @IsOptional()
  @CleanOptional()
  @IsBoolean()
  todayOverDueFollowUp?: boolean

   @IsOptional()
  @CleanOptional()
  @IsDateString()
  startDate?: string

  @IsOptional()
  @CleanOptional()
  @IsDateString()
  endDate?: string

}
