import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, IsUrl, Max, MaxLength, Min, ValidateIf } from 'class-validator';

import { STORE_OFFERS_MODES, type StoreOffersMode } from '../entities/app-settings.entity';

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

  @ApiPropertyOptional({
    enum: STORE_OFFERS_MODES,
    description: "Whose offers price store orders: 'store' (the store's discounts), 'vanflow' (VanFlow's offers instead) or 'both' (stacked).",
  })
  @IsOptional()
  @IsIn(STORE_OFFERS_MODES)
  offersMode?: StoreOffersMode;

  @ApiPropertyOptional({ description: 'Suggest creating an app customer after this many orders (0 = off).' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  suggestOrders?: number;

  @ApiPropertyOptional({ description: '…within this many days.' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  suggestDays?: number;

  @ApiPropertyOptional({ description: '…or once their orders in that window total this much, JOD (0 = off).' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1_000_000)
  suggestTotal?: number;

  @ApiPropertyOptional({ description: 'Issue a new shared key (shown once in the response). The old key stops working.' })
  @IsOptional()
  @IsBoolean()
  newKey?: boolean;
}
