import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';

/**
 * Query for the "not yet in the ERP" screen — the same shape as the sync
 * inbox's, so the two screens read alike: `failed` covers both a row still
 * retrying and one that gave up (dead letter), because to the person looking
 * at it both mean "this document is not in the ERP and needs me".
 */
export class ErpInboxQueryDto {
  @ApiPropertyOptional({ enum: ['pending', 'failed', 'posted'] })
  @IsOptional()
  @IsIn(['pending', 'failed', 'posted'])
  status?: 'pending' | 'failed' | 'posted';

  @ApiPropertyOptional({ minimum: 0, default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  offset?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 200, default: 50 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;
}
