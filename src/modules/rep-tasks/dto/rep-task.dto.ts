import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { TASK_SCHEDULES } from '../task-schedule';

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Create a task, or (every field optional) change one. */
export class SaveRepTaskDto {
  @ApiProperty({ example: 'رتّب رف الشامبو عند العميل' })
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string | null;

  @ApiPropertyOptional({ description: 'Optional customer the task is about.' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  customerNumber?: string | null;

  @ApiProperty({ enum: TASK_SCHEDULES })
  @IsIn(TASK_SCHEDULES as unknown as string[])
  schedule!: (typeof TASK_SCHEDULES)[number];

  @ApiProperty({ example: '2026-12-23', description: 'ONCE: the day; repeating: the first day.' })
  @Matches(DAY)
  startDate!: string;

  @ApiPropertyOptional({ example: '2027-01-31', description: 'Last day of a repeating task.' })
  @IsOptional()
  @Matches(DAY)
  endDate?: string | null;

  @ApiPropertyOptional({ type: [Number], description: 'WEEKDAYS: 0 = Sunday … 6 = Saturday.' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(7)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  weekdays?: number[] | null;

  @ApiProperty({ description: 'For every salesman (a scoped supervisor: every one of his).' })
  @IsBoolean()
  allReps!: boolean;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsUUID('all', { each: true })
  repIds?: string[];
}

/** The salesman marks a task done for a day. */
export class CompleteRepTaskDto {
  @ApiProperty({ example: '2026-12-23' })
  @Matches(DAY)
  day!: string;

  @ApiPropertyOptional({ description: 'The phone clock when he tapped done (ISO).' })
  @IsOptional()
  @IsString()
  doneAt?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string | null;
}
