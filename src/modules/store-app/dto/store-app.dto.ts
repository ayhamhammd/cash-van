import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  ArrayMinSize,
  IsDateString,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';

import { STORE_ORDER_STATUSES, StoreOrderStatus } from '../store-order-mapping';

/** One line of a store order (docs/SPEC-store-app.md §4). */
export class StoreOrderLineDto {
  @ApiProperty({ description: 'ERP SKU id (the store variant’s erpSkuId)' })
  @IsString()
  @MaxLength(100)
  erpSkuId!: string;

  @ApiProperty({ description: 'ERP SKU code' })
  @IsString()
  @MaxLength(100)
  skuCode!: string;

  @ApiProperty()
  @IsString()
  @MaxLength(300)
  name!: string;

  @ApiProperty({ description: 'Quantity in the SKU’s own unit' })
  @IsNumber()
  @Min(0.001)
  @Max(1_000_000)
  quantity!: number;

  @ApiProperty({ description: 'ERP list price of one unit, JOD major' })
  @IsNumber()
  @Min(0)
  unitPrice!: number;

  @ApiPropertyOptional({ description: 'Whole-line discount, JOD major' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  discount?: number;
}

/** Who an app customer is — sent with their order so the first one introduces them (§11). */
export class StoreAppCustomerInfoDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name!: string;

  @ApiProperty()
  @IsString()
  @MinLength(5)
  @MaxLength(40)
  phone!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  address?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(120)
  city?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number;
}

export class CreateStoreOrderDto {
  @ApiProperty({ description: 'The store’s order id — idempotency key' })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  storeOrderId!: string;

  @ApiProperty({ description: 'The number the customer sees' })
  @IsString()
  @MaxLength(50)
  storeOrderNumber!: string;

  @ApiPropertyOptional({ description: 'VanFlow customer number the app account is linked to' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  customerNumber?: string;

  @ApiPropertyOptional({ description: 'Or: the store user id of an app customer VanFlow does not know yet (§10)' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  storeUserId?: string;

  @ApiPropertyOptional({ description: 'The salesman the customer picked for this order (§11) — overrides their own salesman, for this order only' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  salesmanCode?: string;

  @ApiPropertyOptional({ type: StoreAppCustomerInfoDto, description: 'With storeUserId: who the app customer is (§11)' })
  @IsOptional()
  @ValidateNested()
  @Type(() => StoreAppCustomerInfoDto)
  appCustomer?: StoreAppCustomerInfoDto;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;

  @ApiPropertyOptional({ description: 'Delivery address, one line' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  address?: string;

  @ApiPropertyOptional({ description: 'Delivery point from the phone\'s GPS (§12), with deliveryLongitude' })
  @IsOptional()
  @IsNumber()
  @Min(-90)
  @Max(90)
  deliveryLatitude?: number;

  @ApiPropertyOptional({ description: 'Delivery point from the phone\'s GPS (§12), with deliveryLatitude' })
  @IsOptional()
  @IsNumber()
  @Min(-180)
  @Max(180)
  deliveryLongitude?: number;

  @ApiPropertyOptional({ description: 'Order total the customer saw, JOD major' })
  @IsOptional()
  @IsNumber()
  total?: number;

  @ApiProperty({ type: [StoreOrderLineDto] })
  @ValidateNested({ each: true })
  @Type(() => StoreOrderLineDto)
  @ArrayMinSize(1)
  @ArrayMaxSize(300)
  lines!: StoreOrderLineDto[];
}

export class SetStoreSalesmanDto {
  @ApiProperty({ description: 'The salesman code from GET /integration/store/salesmen' })
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  salesmanCode!: string;
}

export class CancelStoreOrderDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;

  /** The store's office cancels: also a confirmed (not delivered) order. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  force?: boolean;
}

export class ActivateStoreAppDto {
  @ApiProperty({ description: 'The phone the customer signs in with' })
  @IsString()
  @MinLength(6)
  @MaxLength(30)
  phone!: string;

  @ApiPropertyOptional({ description: 'Leave empty and the store generates one (shown once)' })
  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password?: string;
}

export class ListStoreOrdersQuery {
  @ApiPropertyOptional({ enum: STORE_ORDER_STATUSES })
  @IsOptional()
  @IsIn(STORE_ORDER_STATUSES)
  status?: StoreOrderStatus;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  repId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  from?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  to?: string;

  @ApiPropertyOptional({ description: "Delivered by: the code of the salesman who made the SALE" })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  soldBy?: string;

  @ApiPropertyOptional({ enum: ['CASH', 'CREDIT', 'CARD', 'CHEQUE', 'TRANSFER'], description: 'How the delivering SALE was paid' })
  @IsOptional()
  @IsIn(['CASH', 'CREDIT', 'CARD', 'CHEQUE', 'TRANSFER'])
  pay?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  limit?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number;
}

export class DeliverStoreOrderDto {
  @ApiProperty({ enum: ['CASH', 'CREDIT'], description: 'Paid in cash at the door, or on the customer\'s account' })
  @IsIn(['CASH', 'CREDIT'])
  paymentType!: 'CASH' | 'CREDIT';
}

/** One line of an edited store order, in VanFlow's terms (the cart the salesman built). */
export class EditStoreOrderLineDto {
  @ApiProperty({ description: 'VanFlow item number' })
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  itemNumber!: string;

  @ApiPropertyOptional({ description: 'The item unit row (box, carton…); omitted for the base unit' })
  @IsOptional()
  @IsUUID()
  itemUnitId?: string;

  @ApiProperty({ description: 'Quantity in that unit' })
  @IsNumber()
  @Min(0.001)
  @Max(1_000_000)
  quantity!: number;
}

/** PUT /store-orders/:id/lines — the order's complete new lines (gift lines are recomputed, never sent). */
export class EditStoreOrderDto {
  @ApiProperty({ type: [EditStoreOrderLineDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(300)
  @ValidateNested({ each: true })
  @Type(() => EditStoreOrderLineDto)
  lines!: EditStoreOrderLineDto[];
}

/** POST /store-orders/:id/reassign — hand a waiting order to another salesman. */
export class ReassignStoreOrderDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  repId!: string;

  @ApiPropertyOptional({ description: "Also make him the customer's salesman (the customer's next orders go to him)." })
  @IsOptional()
  @IsBoolean()
  moveCustomer?: boolean;
}

/** The store asks whether a customer with this (verified) phone exists (§10). */
export class ClaimStoreCustomerDto {
  @ApiProperty({ example: '+962790000000' })
  @IsString()
  @MinLength(7)
  @MaxLength(30)
  phone!: string;
}

/** An app customer VanFlow does not know picked a salesman (§10). */
export class UpsertAppCustomerDto {
  @ApiProperty()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  name!: string;

  @ApiProperty()
  @IsString()
  @MinLength(7)
  @MaxLength(30)
  phone!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  address?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(100)
  city?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  latitude?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  longitude?: number;

  @ApiProperty({ description: 'The salesman code from GET /integration/store/salesmen' })
  @IsString()
  @MinLength(1)
  @MaxLength(50)
  salesmanCode!: string;
}

/** The salesman creates an app customer as a real customer; the app's data prefills it, these override. */
export class ConvertAppCustomerDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(200)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  address?: string;

  @ApiPropertyOptional({ description: 'Customer area (VanFlow area id)' })
  @IsOptional()
  @IsUUID()
  areaId?: string;
}

export class ListAppCustomersQuery {
  @ApiPropertyOptional({ enum: ['pending', 'converted', 'all'], default: 'pending' })
  @IsOptional()
  @IsIn(['pending', 'converted', 'all'])
  status?: 'pending' | 'converted' | 'all';
}

// ── §13: VanFlow's offers in the store app ─────────────────────────────────

/** One store cart line to price with offers. */
export class StoreOfferCartLineDto {
  @ApiProperty({ description: 'The store’s key for the line, echoed back' })
  @IsString()
  @MaxLength(100)
  key!: string;

  @ApiPropertyOptional({ description: 'ERP SKU id (the store variant’s erpSkuId)' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  erpSkuId?: string | null;

  @ApiProperty({ description: 'ERP SKU code' })
  @IsString()
  @MaxLength(100)
  skuCode!: string;

  @ApiProperty({ description: 'Quantity in the SKU’s own unit' })
  @IsNumber()
  @Min(0.001)
  @Max(1_000_000)
  quantity!: number;

  @ApiProperty({ description: 'What the customer pays for one unit before VanFlow offers, JOD' })
  @IsNumber()
  @Min(0)
  unitPrice!: number;
}

/** A store cart, priced with the offers the store switched on. App orders pay cash. */
export class EvaluateStoreOffersDto {
  @ApiPropertyOptional({ description: 'The linked VanFlow customer; empty for guests and unlinked accounts' })
  @IsOptional()
  @IsString()
  @MaxLength(50)
  customerNumber?: string | null;

  @ApiProperty({ type: [String], description: 'Offer ids switched on in the store' })
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  offerIds!: string[];

  @ApiProperty({ type: [StoreOfferCartLineDto] })
  @IsArray()
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => StoreOfferCartLineDto)
  lines!: StoreOfferCartLineDto[];

  @ApiPropertyOptional({ type: [String], description: 'Gift item numbers the customer picked, one entry per piece' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsString({ each: true })
  chosenGifts?: string[];
}
