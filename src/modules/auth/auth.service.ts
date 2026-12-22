import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import * as bcrypt from 'bcrypt';

import { UsersService } from '../users/users.service';
import { RepsService } from '../reps/reps.service';
import { DevicesService } from '../devices/devices.service';
import { LoginDto } from './dto/login.dto';
import { JwtPayload } from './strategies/jwt.strategy';
import { User } from '../users/entities/user.entity';
import { canDeliver, type RepKind } from '../reps/entities/rep.entity';
import { LoginApprovalsService, WebDevice } from '../login-approvals/login-approvals.service';

export interface LoginResponse {
  accessToken: string;
  /**
   * Long-lived, location-only credential, returned only when the caller
   * identified a device. The app stores it outside the session so signing out
   * does not take the trail down with it.
   */
  trackingToken?: string;
  user: {
    id: string;
    userNumber: string;
    name: string;
    userType: string;
    role: string;
    /** Field-rep id linked to this user, or null if not a rep. */
    repId: string | null;
    /** What the linked rep does (SALES | DELIVERY | BOTH); SALES when not a rep. */
    repKind: RepKind;
    permissions: Record<string, boolean>;
    /** Granular dashboard permission keys. */
    permKeys: string[];
    /** True for a fresh salesman login — client must force a password change. */
    mustChangePassword: boolean;
  };
}

/** The password was right, but this browser needs an administrator first. */
export interface ApprovalRequiredResponse {
  approvalRequired: true;
  requestId: string;
  expiresAt: string;
}

@Injectable()
export class AuthService {
  constructor(
    private readonly usersService: UsersService,
    private readonly repsService: RepsService,
    private readonly jwtService: JwtService,
    private readonly devices: DevicesService,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly loginApprovals: LoginApprovalsService,
  ) {}

  /** Sign-out: end the interactive session, leave the device tracking. */
  async closeDeviceSession(deviceId: string): Promise<void> {
    await this.devices.closeSessionByDevice(deviceId);
  }

  /**
   * @param web the browser's device, for web sign-ins. When device approval is
   *   on and this browser is not trusted for the user, no token is issued: the
   *   caller gets an approval request to wait on instead.
   */
  async login(dto: LoginDto, web?: WebDevice): Promise<LoginResponse | ApprovalRequiredResponse> {
    const user = await this.usersService.findByUserNumberWithSecret(dto.userNumber);
    if (!user) {
      throw new UnauthorizedException('Invalid credentials');
    }
    const ok = await bcrypt.compare(dto.password, user.passwordHash);
    if (!ok) {
      throw new UnauthorizedException('Invalid credentials');
    }
    if (!user.isActive) {
      throw new UnauthorizedException('User is disabled');
    }

    // Web only: the mobile app sends a deviceId and is held by device binding.
    if (web && !dto.deviceId) {
      const gate = await this.loginApprovals.gate(user, web);
      if (!gate.allowed) {
        return { approvalRequired: true, requestId: gate.requestId, expiresAt: gate.expiresAt.toISOString() };
      }
    }
    return this.issue(user, dto);
  }

  /**
   * Finish a sign-in an administrator approved. The approvals service checks
   * that this is the browser that asked and that the approval is unused.
   */
  async completeApproved(
    requestId: string,
    rawDevice: string | undefined,
  ): Promise<{ status: string; session?: LoginResponse }> {
    const result = await this.loginApprovals.complete(requestId, rawDevice);
    if (result.status !== 'approved') return { status: result.status };
    const user = await this.userRepo.findOne({ where: { id: result.userId } });
    if (!user || !user.isActive) throw new UnauthorizedException('User is disabled');
    return { status: 'approved', session: await this.issue(user, {} as LoginDto) };
  }

  /** Everything after the password and the device check: the token itself. */
  private async issue(user: User, dto: LoginDto): Promise<LoginResponse> {
    // Stamp last_login_at (best-effort; ignore failure).
    await this.userRepo
      .update(user.id, { lastLoginAt: new Date() })
      .catch(() => undefined);

    // Map the logged-in user to their field rep (1:1), if any.
    const rep = await this.repsService.findByUserId(user.id);

    // Seat licensing: a frozen salesman exists but cannot sign in until their
    // activation key is entered in the dashboard. Checked here rather than at
    // each endpoint so there is one gate, not a list of them to keep in step.
    //
    // Deliberately a distinct code and message: "wrong password" would send the
    // rep and their manager hunting for a credentials problem that is not there.
    if (rep?.isFrozen) {
      throw new UnauthorizedException({
        message:
          'This salesman is not activated yet. Ask the administrator to enter the activation key.',
        code: 'salesman_not_activated',
      });
    }
    const repId = rep?.id ?? null;

    const repKind: RepKind = rep?.kind ?? 'SALES';
    const permissions = this.extractPermissions(user, repKind);
    const permKeys = user.permissions ?? [];
    const payload: JwtPayload = {
      sub: user.id,
      v: 2,
      userNumber: user.userNumber,
      userType: user.userType,
      role: user.role ?? 'viewer',
      repId,
      permissions,
      permKeys,
    };
    const accessToken = await this.jwtService.signAsync(payload);

    // Device binding + the tracking token that outlives sign-out. Only the
    // mobile app sends a deviceId; the dashboard logs in without one and is
    // unaffected, because binding a browser to a salesman would be nonsense.
    let trackingToken: string | undefined;
    if (dto.deviceId) {
      const sessionJti = randomUUID();
      const trackingJti = randomUUID();
      // Claim first: it throws on a conflict, so no token is ever minted for a
      // sign-in that is about to be refused.
      await this.devices.claim(
        user.id,
        { deviceId: dto.deviceId, platform: dto.platform, model: dto.deviceModel },
        sessionJti,
        trackingJti,
      );
      trackingToken = await this.jwtService.signAsync(
        {
          sub: user.id,
          v: 2,
          userNumber: user.userNumber,
          userType: user.userType,
          role: user.role ?? 'viewer',
          repId,
          permissions: {},
          typ: 'tracking',
          deviceId: dto.deviceId,
        } satisfies JwtPayload,
        // Long-lived on purpose: the handset must keep reporting through
        // sign-out, reboot and a night off. Releasing the device is the kill
        // switch (checked per request), not expiry.
        { expiresIn: '3650d', jwtid: trackingJti },
      );
    }

    return {
      accessToken,
      trackingToken,
      user: {
        id: user.id,
        userNumber: user.userNumber,
        name: user.name,
        userType: user.userType,
        role: user.role ?? 'viewer',
        repId,
        repKind,
        permissions,
        permKeys,
        mustChangePassword: user.mustChangePassword ?? false,
      },
    };
  }

  /**
   * Fresh profile for `GET /auth/me` — re-reads the user from the DB so permission
   * changes an admin makes on the dashboard take effect on the app's next refresh
   * (the JWT payload is stale from login time). Falls back to the token's claims.
   */
  async profile(
    current: { sub: string } & Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const user = await this.usersService.findOneOrThrow(current.sub).catch(() => null);
    if (!user) return current;
    // The rep's role is read fresh too: an admin switching a rep to DELIVERY
    // must reach the phone on its next refresh, not on its next sign-in.
    const rep = await this.repsService.findByUserId(user.id).catch(() => null);
    const repKind: RepKind = rep?.kind ?? 'SALES';
    return {
      ...current,
      // `id` + `name` so /auth/me returns a COMPLETE profile (the same shape as
      // the login response). A fresh browser tab — e.g. a print page opened with
      // target="_blank"/noopener, which gets an empty sessionStorage — rehydrates
      // the session from this endpoint via the cookie; without id/name the client
      // profile is incomplete and the auth guard bounces it to /login.
      id: user.id,
      name: user.name,
      role: user.role ?? 'viewer',
      userType: user.userType,
      repKind,
      permissions: this.extractPermissions(user, repKind),
      permKeys: user.permissions ?? [],
    };
  }

  private extractPermissions(user: User, repKind: RepKind = 'SALES'): Record<string, boolean> {
    return {
      // Decided by the rep's kind, not by a user flag (docs/SPEC-delivery-rep.md
      // §6.3): DELIVERY and BOTH open the delivery home.
      canDeliver: canDeliver(repKind),
      canMakeVoucher: user.canMakeVoucher,
      canCreateSale: user.canCreateSale,
      canCreateReturn: user.canCreateReturn,
      canMakeCollection: user.canMakeCollection,
      // Half the container gate; app_settings.containersEnabled is the other
      // half, and the app requires both before it shows the action.
      canHandleContainers: user.canHandleContainers,
      canEditVoucher: user.canEditVoucher,
      canAddCustomer: user.canAddCustomer,
      canCreateCustomerDirect: user.canCreateCustomerDirect,
      // Read by the app to show, or hide, the segment and area pickers of its
      // create-customer form.
      canSetCustomerSegment: user.canSetCustomerSegment,
      canSetCustomerArea: user.canSetCustomerArea,
      canPrintLineDiscount: user.canPrintLineDiscount,
      // Read by the app to decide whether a sale offers فيزا at all.
      canUseCardPayment: user.canUseCardPayment,
      canCashReturn: user.canCashReturn ?? false,
      canRequestStock: user.canRequestStock,
      // A dashboard manager/admin decides stock requests as part of running the
      // office; a "stock manager" holds only this flag. Granting it to
      // manager/admin here keeps the request-queue guard and the FE decide UI in
      // step with assertCan (which bypasses for those roles).
      canApproveStockRequest:
        user.canApproveStockRequest || user.role === 'admin' || user.role === 'manager',
      canCollectOnSale: user.canCollectOnSale,
      // A requirement, not a capability: the app reads it to decide whether to
      // refuse a sign-in and every document while location is denied.
      requireLocation: user.requireLocation,
      // Also a requirement: the app refuses to print a sale or return until its
      // JoFotara QR is back, rather than handing over a copy without one.
      requireTaxQrToPrint: user.requireTaxQrToPrint ?? false,
      canFindCustomers: user.canFindCustomers,
      routesOnly: user.routesOnly,
      canEditCustomerCredit: user.canEditCustomerCredit,
      canAddItems: user.canAddItems,
      canEditExpiry: user.canEditExpiry,
    };
  }
}
