import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString, IsUrl, MaxLength, ValidateIf } from 'class-validator';

/** PATCH /settings/store-app — the store connection (docs/SPEC-store-app.md). */
export class UpdateStoreAppDto {
  @ApiPropertyOptional({ description: 'Store backend origin, e.g. https://api.store.example.com. Empty clears it.' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  @ValidateIf((o: UpdateStoreAppDto) => !!o.baseUrl)
  @IsUrl({ require_tld: false, require_protocol: true, protocols: ['http', 'https'] })
  baseUrl?: string;

  @ApiPropertyOptional({ description: 'The Program features switch.' })
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @ApiPropertyOptional({ description: 'Issue a new shared key (shown once in the response). The old key stops working.' })
  @IsOptional()
  @IsBoolean()
  newKey?: boolean;
}
