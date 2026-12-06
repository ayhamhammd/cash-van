import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, MaxLength, Min, ValidateIf } from 'class-validator';
import type { TaxCalcMethod } from '../entities/app-settings.entity';

const TAX_CALC_METHODS: TaxCalcMethod[] = ['INCLUSIVE', 'EXCLUSIVE'];

export class UpdateAppSettingsDto {
  @ApiPropertyOptional({ example: 'C001', description: 'Single-tenant company id (mobile BFF)' })
  @IsOptional()
  @IsString()
  @MaxLength(32)
  companyNumber?: string;

  @ApiPropertyOptional({ example: 'https://cdn.example.com/logo.png', description: 'Company logo URL' })
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  logoUrl?: string;

  @ApiPropertyOptional({
    example: '1',
    nullable: true,
    description:
      "Warehouse wh_number of the MAIN STORE that van orders are fulfilled from " +
      '(orders draw from here, not the van). null clears it → falls back to the ERP default depot.',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(64)
  mainStoreNumber?: string | null;

  @ApiPropertyOptional({ example: 'شركة ABC للتجارة' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  companyNameAr?: string;

  @ApiPropertyOptional({ example: 'ABC Trading Co.' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  companyNameEn?: string;

  @ApiPropertyOptional({ example: '123456789' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  sellerTin?: string;

  @ApiPropertyOptional({ example: 'Amman, Jordan', description: 'Seller address line' })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  sellerAddress?: string;

  @ApiPropertyOptional({ example: '+96264000000', description: 'Seller contact phone' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  sellerPhone?: string;

  @ApiPropertyOptional({ example: 'JO-AM' })
  @IsOptional()
  @IsString()
  @MaxLength(16)
  sellerCityCode?: string;

  @ApiPropertyOptional({
    enum: TAX_CALC_METHODS,
    example: 'EXCLUSIVE',
    description:
      'Whether unit prices already include tax (INCLUSIVE) or tax is added on top (EXCLUSIVE).',
  })
  @IsOptional()
  @IsIn(TAX_CALC_METHODS)
  taxCalcMethod?: TaxCalcMethod;

  @ApiPropertyOptional({ example: 'Asia/Amman' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  timezone?: string;

  @ApiPropertyOptional({ example: 'ar' })
  @IsOptional()
  @IsString()
  @MaxLength(8)
  locale?: string;

  @ApiPropertyOptional({ minimum: 0, example: 500, description: 'Monthly AI chat message quota' })
  @IsOptional()
  @IsInt()
  @Min(0)
  aiChatQuota?: number;

  @ApiPropertyOptional({ minimum: 0, example: 2000, description: 'Monthly AI inference quota' })
  @IsOptional()
  @IsInt()
  @Min(0)
  aiInferQuota?: number;

  @ApiPropertyOptional({
    example: false,
    description:
      'Master toggle for tobacco ("smoke") tax. OFF (default) ⇒ tobacco items taxed as normal GST.',
  })
  @IsOptional()
  @IsBoolean()
  tobaccoTaxEnabled?: boolean;

  @ApiPropertyOptional({
    example: false,
    description:
      'Program feature: track DAMAGED/EXPIRED returns as a separate inventory ' +
      '(damaged-quantities report, EOD & reconciliation). OFF ⇒ returns unchanged.',
  })
  @IsOptional()
  @IsBoolean()
  damagedReturnsEnabled?: boolean;

  @ApiPropertyOptional({
    example: false,
    description:
      'Program feature: returnable containers — track the empty bucket, crate ' +
      'or basket a product ships in, as van stock and as a per-customer ' +
      'obligation. OFF ⇒ the container actions and reports do not appear and ' +
      'no container document may be posted.',
  })
  @IsOptional()
  @IsBoolean()
  containersEnabled?: boolean;

  @ApiPropertyOptional({
    example: false,
    description:
      'Program feature: a delivery rep may record an increase request (the ' +
      'customer takes more than invoiced) for the office to invoice later.',
  })
  @IsOptional()
  @IsBoolean()
  deliveryIncreaseRequests?: boolean;

  @ApiPropertyOptional({
    example: true,
    description:
      'Program feature: Delivery & collection, the master switch. OFF ⇒ the delivery screens are ' +
      'hidden and the two delivery sub-flags have no effect (their values are kept).',
  })
  @IsOptional()
  @IsBoolean()
  deliveryEnabled?: boolean;

  @ApiPropertyOptional({
    example: false,
    description:
      'Program feature: item targets — a salesman target per item (quantity or amount) on the ' +
      'targets page. OFF ⇒ hidden; stored targets are kept. Measured only, not paid.',
  })
  @IsOptional()
  @IsBoolean()
  itemTargetsEnabled?: boolean;

  @ApiPropertyOptional({
    description:
      "Program feature: the customers' store app (7StorePlace) — office activation of customers, " +
      'the store choosing a salesman, store orders. OFF ⇒ the store is refused; nothing is lost.',
  })
  @IsOptional()
  @IsBoolean()
  storeAppEnabled?: boolean;

  @ApiPropertyOptional({
    example: true,
    description:
      'Program feature: a delivery needs a photo and the customer\'s signature ' +
      '(a refused delivery a photo only). OFF ⇒ proofs are optional.',
  })
  @IsOptional()
  @IsBoolean()
  deliveryProofRequired?: boolean;

  @ApiPropertyOptional({
    example: true,
    description: 'Program feature: salesman target figures and progress include tax (OFF ⇒ before tax).',
  })
  @IsOptional()
  @IsBoolean()
  targetsIncludeTax?: boolean;

  @ApiPropertyOptional({
    example: true,
    description: 'Program feature: cash sales count in the salesman sales figure (OFF ⇒ credit sales only).',
  })
  @IsOptional()
  @IsBoolean()
  targetsSalesIncludeCash?: boolean;

  @ApiPropertyOptional({
    example: 'DMG',
    nullable: true,
    description: 'ERP warehouse code damaged/expired returns are pushed to (instead of the van).',
  })
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @MaxLength(64)
  damagedWarehouseCode?: string | null;
}
