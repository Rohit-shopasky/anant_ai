import { IsNotEmpty, IsOptional, IsDateString, IsNumber, IsString, IsArray } from 'class-validator'
import { Type } from 'class-transformer'
import { CleanOptional } from '../decorators'

export class DailyStimulationDto {
  @IsNotEmpty()
  @IsDateString()
  date!: string

  @IsNotEmpty()
  @Type(() => Number)
  @IsNumber()
  day!: number

  @IsOptional()
  @CleanOptional()
  @IsArray()
  medications?: any[]

  @IsOptional()
  @CleanOptional()
  follicles?: { left?: any; right?: any }

  @IsOptional()
  @CleanOptional()
  @Type(() => Number)
  @IsNumber()
  endometriumThickness?: number

  @IsOptional()
  @CleanOptional()
  @Type(() => Number)
  @IsNumber()
  estradiol?: number

  @IsOptional()
  @CleanOptional()
  @Type(() => Number)
  @IsNumber()
  lh?: number

  @IsOptional()
  @CleanOptional()
  @Type(() => Number)
  @IsNumber()
  progesterone?: number

  @IsOptional()
  @CleanOptional()
  @IsString()
  notes?: string
}
