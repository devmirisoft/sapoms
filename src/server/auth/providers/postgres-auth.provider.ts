import "server-only";

import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { mapPostgresUserToLegacyProfile, getProfileId } from "@/server/auth/legacy-auth.mapper";
import { verifyPassword } from "@/server/auth/password";
import { LEGACY_ROLE_MAP, type AuthRole, type LegacyRoleType } from "./types";

export type AuthenticatedPostgresUser = {
  userId: bigint;
  role: AuthRole;
  email: string;
  displayName: string;
  tokenVersion: number;
  profileId: bigint;
  profile: Record<string, unknown>;
  diagnosticPasswordId?: bigint;
};

export interface PostgresAuthenticationProvider {
  authenticate(input: {
    email: string;
    password: string;
    roleType?: string;
  }): Promise<AuthenticatedPostgresUser>;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function normalizeLoginIdentifier(value: string): string {
  return value.trim().toLowerCase();
}

// Dealers sign in with an email, a username, a dealer code, or a legacy PHP id;
// every lookup goes through this so OTP and password login accept the same set.
function loginIdentifierWhere(identifier: string): Prisma.UserWhereInput {
  const normalized = normalizeLoginIdentifier(identifier);
  return {
    OR: [
      { normalizedEmail: normalized },
      { normalizedUsername: normalized },
      { dealerProfile: { dealerCode: identifier.trim() } },
      { dealerProfile: { legacyPhpId: identifier.trim() } },
    ],
  };
}

const authUserInclude = {
  adminProfile: true,
  accountantProfile: true,
  staffProfile: {
    select: {
      id: true,
      displayName: true,
      designation: true,
      imageUrl: true,
      location: true,
      staffRoleType: true,
      salesRegion: true,
    },
  },
  dealerProfile: true,
} satisfies Prisma.UserInclude;

function displayNameFromProfile(profile: Record<string, unknown>, role: AuthRole) {
  const keys = role === "DEALER" ? ["Dealer_Name", "name"] : ["name", "staff_name", "ADMIN_NAME"];
  for (const key of keys) {
    const value = profile[key];
    if (value !== undefined && value !== null && String(value).trim()) return String(value).trim();
  }
  return "";
}

function toAuthenticatedPostgresUser(
  user: NonNullable<Awaited<ReturnType<typeof findPostgresUserByLoginIdentifier>>>,
  diagnosticPasswordId?: bigint,
): AuthenticatedPostgresUser {
  const profile = mapPostgresUserToLegacyProfile(user);
  const profileId = getProfileId(user);

  return {
    userId: user.id,
    role: user.role,
    email: user.email,
    displayName: displayNameFromProfile(profile, user.role),
    tokenVersion: user.tokenVersion,
    profileId,
    profile,
    diagnosticPasswordId,
  };
}

function findPostgresUserByLoginIdentifier(identifier: string) {
  return prisma.user.findFirst({ where: loginIdentifierWhere(identifier), include: authUserInclude });
}

export async function findActivePostgresUserByLoginIdentifier(identifier: string): Promise<AuthenticatedPostgresUser> {
  if (!normalizeLoginIdentifier(identifier)) throw new Error("Invalid credentials");

  const user = await findPostgresUserByLoginIdentifier(identifier);
  if (!user || user.deletedAt || user.status !== "ACTIVE") throw new Error("Invalid credentials");

  return toAuthenticatedPostgresUser(user);
}

// For an admin signing in as a dealer: no password, so the caller must already be an admin.
export async function findActivePostgresDealer(dealerId: bigint): Promise<AuthenticatedPostgresUser> {
  const user = await prisma.user.findFirst({ where: { role: "DEALER", dealerProfile: { id: dealerId } }, include: authUserInclude });
  if (!user || user.deletedAt || user.status !== "ACTIVE") throw new Error("Dealer account is not active");

  return toAuthenticatedPostgresUser(user);
}

// Same, for an admin signing in as a staff member (never an NSM, who lives in admin_profiles).
export async function findActivePostgresStaff(staffId: bigint): Promise<AuthenticatedPostgresUser> {
  const user = await prisma.user.findFirst({ where: { role: { in: ["STAFF", "RSM", "ASM"] }, staffProfile: { id: staffId } }, include: authUserInclude });
  if (!user || user.deletedAt || user.status !== "ACTIVE") throw new Error("Staff account is not active");

  return toAuthenticatedPostgresUser(user);
}

// Same, for an NSM, addressed by its admin_profiles id.
export async function findActivePostgresNsm(nsmId: bigint): Promise<AuthenticatedPostgresUser> {
  const user = await prisma.user.findFirst({ where: { role: "NSM", adminProfile: { id: nsmId } }, include: authUserInclude });
  if (!user || user.deletedAt || user.status !== "ACTIVE") throw new Error("NSM account is not active");

  return toAuthenticatedPostgresUser(user);
}

// Wrong passwords in a row: the 5th locks password login for a minute, the 8th for five minutes.
// After that, everyone but an admin must reset by emailed code; an admin instead gets another
// five-minute lock after each further wrong try, so the one account nobody can reset never locks for good.
export const LOGIN_COOLDOWN_AT = 5;
export const LOGIN_LOCK_AT = 8;

export class LoginLimitError extends Error {
  constructor(
    readonly kind: "wrong" | "locked" | "reset_required",
    /** wrong: tries before the next lock and that lock's length; locked: seconds until it opens. */
    readonly detail: { triesLeft?: number; lockMinutes?: number; retryAfter?: number; resetAfter?: boolean } = {},
  ) {
    super("Invalid credentials");
  }
}

// Spends one attempt before the password is checked, in a single conditional UPDATE: Postgres
// re-checks the WHERE under the row lock, so simultaneous guesses can't slip past a lock, and a
// locked account never has its password checked at all. Times are UTC wall-clock, as Prisma stores
// DateTime in these timestamp-without-time-zone columns. Returns the new count, or null when locked.
async function claimLoginAttempt(userId: bigint, isAdmin: boolean) {
  const rows = await prisma.$queryRaw<{ failed_login_count: number }[]>`
    UPDATE "users" SET
      "failed_login_count" = "failed_login_count" + 1,
      "login_locked_until" = CASE
        WHEN "failed_login_count" + 1 = ${LOGIN_COOLDOWN_AT} THEN (now() AT TIME ZONE 'UTC') + interval '1 minute'
        WHEN "failed_login_count" + 1 >= ${LOGIN_LOCK_AT} THEN (now() AT TIME ZONE 'UTC') + interval '5 minutes'
        ELSE "login_locked_until" END
    WHERE "id" = ${userId}
      AND ("login_locked_until" IS NULL OR "login_locked_until" <= (now() AT TIME ZONE 'UTC'))
      AND ("failed_login_count" < ${LOGIN_LOCK_AT} OR ${isAdmin}::boolean)
    RETURNING "failed_login_count"`;
  return rows[0] ? Number(rows[0].failed_login_count) : null;
}

async function lockedError(userId: bigint, isAdmin: boolean) {
  const row = await prisma.user.findUnique({ where: { id: userId }, select: { failedLoginCount: true, loginLockedUntil: true } });
  const count = row?.failedLoginCount ?? 0;
  const resetAfter = !isAdmin && count >= LOGIN_LOCK_AT;
  const waitMs = (row?.loginLockedUntil?.getTime() ?? 0) - Date.now();
  if (waitMs <= 0 && resetAfter) return new LoginLimitError("reset_required");
  return new LoginLimitError("locked", { retryAfter: Math.max(1, Math.ceil(waitMs / 1000)), resetAfter });
}

function wrongPasswordError(count: number, isAdmin: boolean) {
  if (count === LOGIN_COOLDOWN_AT) return new LoginLimitError("locked", { retryAfter: 60, lockMinutes: 1 });
  if (count >= LOGIN_LOCK_AT) return new LoginLimitError("locked", { retryAfter: 300, lockMinutes: 5, resetAfter: !isAdmin });
  return count < LOGIN_COOLDOWN_AT
    ? new LoginLimitError("wrong", { triesLeft: LOGIN_COOLDOWN_AT - count, lockMinutes: 1 })
    : new LoginLimitError("wrong", { triesLeft: LOGIN_LOCK_AT - count, lockMinutes: 5, resetAfter: !isAdmin });
}

export class PrismaPostgresAuthenticationProvider implements PostgresAuthenticationProvider {
  async authenticate(input: { email: string; password: string; roleType?: string }): Promise<AuthenticatedPostgresUser> {
    const expectedRole = input.roleType ? LEGACY_ROLE_MAP[input.roleType as LegacyRoleType] : undefined;
    if (!normalizeLoginIdentifier(input.email) || (input.roleType && !expectedRole)) throw new Error("Invalid credentials");

    const user = await findPostgresUserByLoginIdentifier(input.email);

    if (!user || user.deletedAt || user.status !== "ACTIVE") throw new Error("Invalid credentials");
    if (expectedRole && user.role !== expectedRole) throw new Error("Invalid credentials");

    const isAdmin = user.role === "ADMIN";
    const attempts = await claimLoginAttempt(user.id, isAdmin);
    if (attempts === null) throw await lockedError(user.id, isAdmin);

    let diagnosticPasswordId: bigint | undefined;
    // The account's own hash is always checked first; a temporary password is
    // only ever a fallback, and only for dealer and staff profiles.
    const passwordMatches = await verifyPassword(input.password, user.passwordHash);
    if (!passwordMatches) {
      const owner = user.dealerProfile?.id
        ? { dealerId: user.dealerProfile.id }
        : user.staffProfile?.id
          ? { staffId: user.staffProfile.id }
          : null;
      if (!owner) throw wrongPasswordError(attempts, isAdmin);
      const now = new Date();
      const candidates = await prisma.diagnosticPassword.findMany({
        where: { ...owner, revokedAt: null, expiresAt: { gt: now } },
        orderBy: { createdAt: "desc" },
        take: 5,
        select: { id: true, passwordHash: true },
      });
      for (const candidate of candidates) {
        if (await verifyPassword(input.password, candidate.passwordHash)) {
          diagnosticPasswordId = candidate.id;
          await prisma.diagnosticPassword.update({ where: { id: candidate.id }, data: { lastUsedAt: now } });
          break;
        }
      }
      if (!diagnosticPasswordId) throw wrongPasswordError(attempts, isAdmin);
    }

    await prisma.user.update({ where: { id: user.id }, data: { failedLoginCount: 0, loginLockedUntil: null } });
    return toAuthenticatedPostgresUser(user, diagnosticPasswordId);
  }
}

export const postgresAuthenticationProvider = new PrismaPostgresAuthenticationProvider();