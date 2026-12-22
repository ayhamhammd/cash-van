import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import type { User, UserRole, UserType } from '../entities/user.entity';

export class UserResponseDto {
  @ApiProperty() id!: string;
  @ApiProperty() userNumber!: string;
  @ApiProperty() name!: string;
  @ApiProperty() userType!: UserType;
  @ApiProperty() role!: UserRole;
  @ApiPropertyOptional() nameAr!: string | null;
  @ApiPropertyOptional() nameEn!: string | null;
  @ApiPropertyOptional() email!: string | null;
  @ApiPropertyOptional() lastLoginAt!: Date | null;
  @ApiProperty() isActive!: boolean;
  @ApiProperty() canMakeVoucher!: boolean;
  @ApiProperty() canCreateSale!: boolean;
  @ApiProperty() canCreateReturn!: boolean;
  @ApiProperty() canMakeCollection!: boolean;
  @ApiProperty() canHandleContainers!: boolean;
  @ApiProperty() canEditVoucher!: boolean;
  @ApiProperty({ enum: ['all', 'assigned'] }) repScopeMode!: 'all' | 'assigned';
  /**
   * Assigned salesmen. Only populated on the single-user endpoint — the list
   * would need one extra query per row to fill it, for a column nobody reads.
   */
  @ApiPropertyOptional({ type: [String] }) repIds?: string[];
  @ApiProperty() canAddCustomer!: boolean;
  @ApiProperty() canCreateCustomerDirect!: boolean;
  @ApiProperty() canSetCustomerSegment!: boolean;
  @ApiProperty() canSetCustomerArea!: boolean;
  @ApiProperty() canPrintLineDiscount!: boolean;
  @ApiProperty() canUseCardPayment!: boolean;
  @ApiProperty() canCashReturn!: boolean;
  @ApiProperty() canRequestStock!: boolean;
  @ApiProperty() canApproveStockRequest!: boolean;
  @ApiProperty() canCollectOnSale!: boolean;
  /**
   * Whether this rep must keep location on.
   *
   * A REQUIREMENT, not a grant — every other flag here allows something and
   * this one takes something away, which is why it is not named canX.
   */
  @ApiProperty() requireLocation!: boolean;
  /** No sale or return is printed until its JoFotara QR is back. Also a REQUIREMENT. */
  @ApiProperty() requireTaxQrToPrint!: boolean;
  @ApiProperty() canFindCustomers!: boolean;
  @ApiProperty() routesOnly!: boolean;
  @ApiProperty() canEditCustomerCredit!: boolean;
  @ApiProperty() canAddItems!: boolean;
  @ApiProperty() canEditExpiry!: boolean;
  /**
   * Developer / support account: signs in from any device without the
   * administrator approval everyone else needs.
   *
   * Carried here because an administrator sets it per account, and a flag that
   * can be set but not read back is how a setting silently reverts — the drawer
   * reopens showing the default and the next save writes it away.
   */
  @ApiProperty() skipDeviceApproval!: boolean;
  @ApiProperty({ type: [String] }) permissions!: string[];
  @ApiProperty() createdAt!: Date;
  @ApiProperty() updatedAt!: Date;

  static fromEntity(u: User): UserResponseDto {
    return {
      id: u.id,
      userNumber: u.userNumber,
      name: u.name,
      userType: u.userType,
      role: u.role,
      nameAr: u.nameAr ?? null,
      nameEn: u.nameEn ?? null,
      email: u.email ?? null,
      lastLoginAt: u.lastLoginAt ?? null,
      isActive: u.isActive,
      canMakeVoucher: u.canMakeVoucher,
      canCreateSale: u.canCreateSale,
      canCreateReturn: u.canCreateReturn,
      canMakeCollection: u.canMakeCollection,
      canHandleContainers: u.canHandleContainers,
      canEditVoucher: u.canEditVoucher,
      repScopeMode: u.repScopeMode,
      canAddCustomer: u.canAddCustomer,
      canCreateCustomerDirect: u.canCreateCustomerDirect,
      canSetCustomerSegment: u.canSetCustomerSegment,
      canSetCustomerArea: u.canSetCustomerArea,
      canPrintLineDiscount: u.canPrintLineDiscount,
      canUseCardPayment: u.canUseCardPayment,
      canCashReturn: u.canCashReturn ?? false,
      canRequestStock: u.canRequestStock,
      canApproveStockRequest: u.canApproveStockRequest,
      canCollectOnSale: u.canCollectOnSale,
      requireLocation: u.requireLocation,
      requireTaxQrToPrint: u.requireTaxQrToPrint ?? false,
      canFindCustomers: u.canFindCustomers,
      routesOnly: u.routesOnly,
      canEditCustomerCredit: u.canEditCustomerCredit,
      canAddItems: u.canAddItems,
      canEditExpiry: u.canEditExpiry,
      skipDeviceApproval: u.skipDeviceApproval,
      permissions: u.permissions ?? [],
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
    };
  }
}
