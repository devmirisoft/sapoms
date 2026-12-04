import "server-only";

import { createHash, randomBytes } from "crypto";
import type { Prisma } from "@prisma/client";
import jwt from "jsonwebtoken";
import { cookies } from "next/headers";
import type { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/server/db/prisma";
import { requestIp, userAgent } from "@/server/http/request-meta";
import { getProfileId, mapPostgresUserToLegacyProfile } from "@/server/auth/legacy-auth.mapper";
import type { AuthenticatedPostgresUser } from "@/server/auth/providers/postgres-auth.provider";
import type { ImpersonationDeps } from "./impersonation";
import type { AuthRole } from "./providers/types";

export const ACCESS_COOKIE = "omsons_access";
export const REFRESH_COOKIE = "omsons_refresh";
const ACCESS_TTL_SECONDS = 15 * 600;
const REFRESH_TTL_SECONDS = 30 * 24 * 60 * 60;

type UserWithProfiles = Awaited<ReturnType<typeof loadUserWithProfiles>>;

export type AuthActor = {
  userId: bigint;
  sessionId: string;
  role: AuthRole;
  profileId: bigint;
  adminId?: bigint;
  accountantId?: bigint;
  staffId?: bigint;
  dealerId?: bigint;
  warehouse?: string;
  /** Staff subtype: "1" Sales Manager, "2" Staff, "ASM"/"RSM". */
  staffRoleType?: string;
  email: string;
  displayName: string;
};

type AccessClaims = jwt.JwtPayload & {
  sub: string;
  role: AuthRole;
  sid: string;
  tokenVersion: number;
};

function jwtSecret() {
  const secret = process.env.JWT_SECRET?.trim();
  if (!secret) throw new Error("JWT_SECRET is not configured");
  return secret;
}

function refreshPepper() {
  return process.env.AUTH_REFRESH_PEPPER?.trim() || jwtSecret();
}

function issuer() {
  return process.env.AUTH_JWT_ISSUER?.trim() || "omsons";
}

function audience() {
  return process.env.AUTH_JWT_AUDIENCE?.trim() || "omsons-web";
}

// Re-exported so the existing importers of these from session.ts keep working.
export { requestIp, userAgent };

export function hashRefreshToken(refreshToken: string) {
  return createHash("sha256").update(`${refreshToken}${refreshPepper()}`).digest("hex");
}

export function generateRefreshToken() {
  return randomBytes(48).toString("base64url");
}

export function signAccessToken(input: { userId: bigint; sessionId: string; role: AuthRole; tokenVersion: number }) {
  return jwt.sign(
    {
      sub: input.userId.toString(),
      role: input.role,
      sid: input.sessionId,
      tokenVersion: input.tokenVersion,
    },
    jwtSecret(),
    {
      algorithm: "HS256",
      expiresIn: ACCESS_TTL_SECONDS,
      issuer: issuer(),
      audience: audience(),
    },
  );
}

// TLS ends at nginx, so the scheme the browser used arrives as X-Forwarded-Proto (Next fills in
// "http" when the proxy leaves it out). A browser drops a Secure cookie sent over plain HTTP, so
// those visitors get the cookies without the flag.
function isHttpsRequest(request: NextRequest) {
  return request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https";
}

function cookieOptions(maxAge: number, sameSite: "lax" | "strict", path: string, isHttps: boolean) {
  return {
    httpOnly: true,
    secure: isHttps,
    sameSite,
    path,
    maxAge,
  } as const;
}

export function setAuthCookies(response: NextResponse, accessToken: string, refreshToken: string, request: NextRequest) {
  const secure = isHttpsRequest(request);
  response.cookies.set(ACCESS_COOKIE, accessToken, cookieOptions(ACCESS_TTL_SECONDS, "lax", "/", secure));
  response.cookies.set(REFRESH_COOKIE, refreshToken, cookieOptions(REFRESH_TTL_SECONDS, "strict", "/api/auth", secure));
}

// While an admin is signed in as a dealer this holds only the opaque restoration token; the
// server keeps its hash in auth_impersonations (see impersonation.ts). Path /api/auth, like the
// refresh cookie, so only the auth routes (logout among them) ever receive it.
export const IMPERSONATOR_COOKIE = "omsons_impersonator";

export function clearAccessCookie(response: NextResponse, request: NextRequest) {
  response.cookies.set(ACCESS_COOKIE, "", { ...cookieOptions(0, "lax", "/", isHttpsRequest(request)), expires: new Date(0) });
}

export function clearAuthCookies(response: NextResponse, request: NextRequest) {
  const secure = isHttpsRequest(request);
  clearAccessCookie(response, request);
  response.cookies.set(REFRESH_COOKIE, "", { ...cookieOptions(0, "strict", "/api/auth", secure), expires: new Date(0) });
  response.cookies.set(IMPERSONATOR_COOKIE, "", { ...cookieOptions(0, "strict", "/api/auth", secure), expires: new Date(0) });
}

export function setImpersonatorCookie(response: NextResponse, restorationToken: string, expiresAt: Date, request: NextRequest) {
  const maxAge = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
  response.cookies.set(IMPERSONATOR_COOKIE, restorationToken, cookieOptions(maxAge, "strict", "/api/auth", isHttpsRequest(request)));
}

export function impersonationDeps(): ImpersonationDeps {
  return { db: prisma, hashToken: hashRefreshToken, generateToken: generateRefreshToken, issueAccessToken: signAccessToken };
}

// The session behind this request: from the access token, or once that has expired (or the
// browser dropped it), from the refresh cookie, which /api/auth/* routes still receive.
export async function currentSessionId(request: NextRequest): Promise<string | null> {
  const accessToken = request.cookies.get(ACCESS_COOKIE)?.value;
  if (accessToken) {
    try {
      return verifyAccessToken(accessToken).sid;
    } catch {
      // Expired or invalid: fall back to the refresh cookie.
    }
  }
  const refreshToken = request.cookies.get(REFRESH_COOKIE)?.value;
  if (!refreshToken) return null;
  const session = await prisma.authSession.findUnique({ where: { refreshTokenHash: hashRefreshToken(refreshToken) }, select: { id: true } });
  return session?.id ?? null;
}

export async function writeAuthAuditLog(input: {
  sessionId?: string;
  userId?: bigint;
  role?: AuthRole;
  eventType: string;
  request?: NextRequest;
  metadata?: Record<string, unknown>;
  // The admin audit-trail columns. Optional, so the call sites that predate them
  // keep writing exactly the rows they wrote before.
  action?: string;
  entity?: string;
  entityId?: string;
  actorName?: string;
  actorEmail?: string;
  oldValues?: Record<string, unknown> | null;
  newValues?: Record<string, unknown> | null;
  requestId?: string;
}) {
  await prisma.authAuditLog.create({
    data: {
      sessionId: input.sessionId,
      role: input.role,
      eventType: input.eventType,
      ipAddress: input.request ? requestIp(input.request) : null,
      userAgent: input.request ? userAgent(input.request) : null,
      actorId: input.userId ?? null,
      actorName: input.actorName ?? null,
      actorEmail: input.actorEmail ?? null,
      action: input.action ?? null,
      entity: input.entity ?? null,
      entityId: input.entityId ?? null,
      oldValues: (input.oldValues ?? undefined) as Prisma.InputJsonValue | undefined,
      newValues: (input.newValues ?? undefined) as Prisma.InputJsonValue | undefined,
      requestId: input.requestId ?? null,
      metadata: {
        ...(input.metadata ?? {}),
        ...(input.userId ? { userId: input.userId.toString() } : {}),
      },
    },
  }).catch(() => undefined);
}

export async function createSessionForUser(actor: AuthenticatedPostgresUser, request: NextRequest) {
  const refreshToken = generateRefreshToken();
  const refreshTokenHash = hashRefreshToken(refreshToken);
  const expiresAt = new Date(Date.now() + REFRESH_TTL_SECONDS * 1000);

  const session = await prisma.$transaction(async (tx) => {
    const created = await tx.authSession.create({
      data: {
        userId: actor.userId,
        refreshTokenHash,
        expiresAt,
        ipAddress: requestIp(request),
        userAgent: userAgent(request),
      },
    });

    await tx.user.update({
      where: { id: actor.userId },
      data: { lastLoginAt: new Date() },
    });

    await tx.authAuditLog.create({
      data: {
        sessionId: created.id,
        role: actor.role,
        // eventType stays LOGIN_SUCCEEDED — hundreds of rows already carry it.
        // The action/entity columns are what the admin audit page reads.
        eventType: "LOGIN_SUCCEEDED",
        action: "LOGIN",
        entity: "USER",
        entityId: actor.userId.toString(),
        actorId: actor.userId,
        actorName: actor.displayName,
        actorEmail: actor.email,
        ipAddress: requestIp(request),
        userAgent: userAgent(request),
        metadata: {
          userId: actor.userId.toString(),
          ...(actor.diagnosticPasswordId ? { diagnosticPasswordId: actor.diagnosticPasswordId.toString(), authMethod: "diagnosticPassword" } : {}),
        },
      },
    });

    return created;
  });

  return {
    session,
    accessToken: signAccessToken({
      userId: actor.userId,
      sessionId: session.id,
      role: actor.role,
      tokenVersion: actor.tokenVersion,
    }),
    refreshToken,
  };
}

export function verifyAccessToken(token: string): AccessClaims {
  const payload = jwt.verify(token, jwtSecret(), {
    algorithms: ["HS256"],
    issuer: issuer(),
    audience: audience(),
  });
  if (!payload || typeof payload !== "object") throw new Error("Invalid token");
  const claims = payload as AccessClaims;
  if (!claims.sub || !claims.sid || !claims.role || typeof claims.tokenVersion !== "number") throw new Error("Invalid token claims");
  if (!["ADMIN", "NSM", "ACCOUNTANT", "RSM", "ASM", "STAFF", "DEALER"].includes(claims.role)) throw new Error("Invalid token role");
  return claims;
}

async function loadUserWithProfiles(userId: bigint) {
  return prisma.user.findUnique({
    where: { id: userId },
    include: {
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
          warehouse: true,
        },
      },
      dealerProfile: true,
    },
  });
}

function assertActiveUser(user: NonNullable<UserWithProfiles>, claims?: Pick<AccessClaims, "role" | "tokenVersion">) {
  if (user.deletedAt || user.status !== "ACTIVE") throw new Error("User is not active");
  if (claims && (user.role !== claims.role || user.tokenVersion !== claims.tokenVersion)) throw new Error("Token mismatch");
}

export async function loadActiveSession(claims: AccessClaims) {
  const userId = BigInt(claims.sub);
  // userId comes from the token, so both reads go out together: one round trip, not two.
  const now = new Date();
  const [session, user] = await Promise.all([
    prisma.authSession.findUnique({
      where: { id: claims.sid },
      include: { impersonationsAsAdmin: { where: { endedAt: null, expiresAt: { gt: now } }, select: { id: true }, take: 1 } },
    }),
    loadUserWithProfiles(userId),
  ]);
  if (!session || session.revokedAt || session.expiresAt <= now) throw new Error("Session is not active");
  if (session.userId !== userId) throw new Error("Session mismatch");
  // An admin session paused behind an active dealer impersonation is unusable until restored.
  if (session.impersonationsAsAdmin.length) throw new Error("Session is paused");

  if (!user) throw new Error("User not found");
  assertActiveUser(user, claims);
  getProfileId(user);
  return { session, user };
}

function actorFromUser(sessionId: string, user: NonNullable<UserWithProfiles>): AuthActor {
  const profile = mapPostgresUserToLegacyProfile(user) as Record<string, unknown>;
  const profileId = getProfileId(user);
  return {
    userId: user.id,
    sessionId,
    role: user.role,
    profileId,
    ...(user.role === "ADMIN" ? { adminId: profileId } : {}),
    ...(user.role === "ACCOUNTANT" ? { accountantId: profileId } : {}),
    ...(user.role === "STAFF" || user.role === "RSM" || user.role === "ASM" ? { staffId: profileId } : {}),
    ...(user.role === "DEALER" ? { dealerId: profileId } : {}),
    ...(user.staffProfile?.warehouse ? { warehouse: user.staffProfile.warehouse } : {}),
    ...(user.staffProfile?.staffRoleType ? { staffRoleType: user.staffProfile.staffRoleType } : {}),
    email: user.email,
    displayName: String(profile.name ?? profile.staff_name ?? profile.Dealer_Name ?? profile.ADMIN_NAME ?? ""),
  };
}

export async function requireAuth(): Promise<AuthActor> {
  const cookieStore = await cookies();
  const token = cookieStore.get(ACCESS_COOKIE)?.value;
  if (!token) throw new Error("Unauthenticated");
  const claims = verifyAccessToken(token);
  const { session, user } = await loadActiveSession(claims);
  return actorFromUser(session.id, user);
}

export async function requireRole(roles: AuthRole | AuthRole[]) {
  const actor = await requireAuth();
  const allowed = Array.isArray(roles) ? roles : [roles];
  if (!allowed.includes(actor.role)) throw new Error("Forbidden");
  return actor;
}

export async function currentProfileForAccessToken(token: string) {
  const claims = verifyAccessToken(token);
  const { user } = await loadActiveSession(claims);
  return mapPostgresUserToLegacyProfile(user);
}

export async function rotateRefreshToken(refreshToken: string, request?: NextRequest) {
  const refreshTokenHash = hashRefreshToken(refreshToken);
  const session = await prisma.authSession.findUnique({ where: { refreshTokenHash } });
  if (!session || session.revokedAt || session.expiresAt <= new Date()) throw new Error("Invalid refresh token");

  const user = await loadUserWithProfiles(session.userId);
  if (!user) throw new Error("User not found");
  assertActiveUser(user);
  getProfileId(user);

  const nextRefreshToken = generateRefreshToken();
  const nextRefreshTokenHash = hashRefreshToken(nextRefreshToken);
  // Compare-and-set on the presented hash: a logout that revoked this session, an impersonation
  // that parked it, or a concurrent refresh that already rotated it, all landing after the read
  // above, make this match nothing. An unconditional write here let a refresh that was in flight
  // during logout hand the browser the revoked dealer session's cookies over the restored admin ones.
  const rotated = await prisma.authSession.updateMany({
    where: { id: session.id, refreshTokenHash, revokedAt: null, expiresAt: { gt: new Date() } },
    data: {
      refreshTokenHash: nextRefreshTokenHash,
      lastUsedAt: new Date(),
    },
  });
  if (rotated.count !== 1) throw new Error("Invalid refresh token");
  const updated = { ...session, refreshTokenHash: nextRefreshTokenHash };

  await writeAuthAuditLog({
    sessionId: updated.id,
    userId: user.id,
    role: user.role,
    eventType: "TOKEN_REFRESHED",
    request,
  });

  return {
    session: updated,
    accessToken: signAccessToken({ userId: user.id, sessionId: updated.id, role: user.role, tokenVersion: user.tokenVersion }),
    refreshToken: nextRefreshToken,
  };
}

export async function revokeSession(sessionId: string, request?: NextRequest) {
  // Only a live session is revoked, so a retried logout neither re-stamps revokedAt nor logs twice.
  const revoked = await prisma.authSession.updateMany({
    where: { id: sessionId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (revoked.count === 0) return;
  const session = await prisma.authSession.findUnique({ where: { id: sessionId }, include: { user: true } });
  if (!session) return;
  await writeAuthAuditLog({
    sessionId: session.id,
    userId: session.userId,
    role: session.user.role,
    eventType: "LOGOUT",
    action: "LOGOUT",
    entity: "USER",
    entityId: session.userId.toString(),
    actorEmail: session.user.email,
    request,
  });
}
