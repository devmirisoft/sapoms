import "server-only";

import { createHash, randomInt, timingSafeEqual } from "crypto";
import { prisma } from "@/server/db/prisma";
import type { AuthRole } from "@/server/auth/providers/types";

export const OTP_TTL_MS = 5 * 60 * 1000;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_RESEND_COOLDOWN_MS = 30 * 1000;

// Dealers, staff-profile roles and NSMs get an emailed second factor; admins and accountants use a password alone.
const EMAIL_OTP_ROLES = new Set<AuthRole>(["DEALER", "STAFF", "RSM", "ASM", "NSM"]);

export function isEmailOtpEnabled() {
  return process.env.ENABLE_EMAIL_OTP === "true";
}

export function requiresEmailOtp(role: AuthRole) {
  return EMAIL_OTP_ROLES.has(role);
}

// Forgot Password: the emailed-code roles plus accountants, who never sign in by code alone.
// The admin can't reset by email; their lockout never requires it (see postgres-auth.provider.ts).
export function canResetPasswordByEmail(role: AuthRole) {
  return requiresEmailOtp(role) || role === "ACCOUNTANT";
}

function otpPepper() {
  const pepper = process.env.AUTH_OTP_PEPPER?.trim();
  if (!pepper) throw new Error("AUTH_OTP_PEPPER is not configured");
  return pepper;
}

export function generateEmailOtp() {
  return String(randomInt(0, 1_000_000)).padStart(6, "0");
}

export function hashEmailOtp(userId: bigint, otp: string) {
  return createHash("sha256")
    .update(`${userId.toString()}:${otp}:${otpPepper()}`)
    .digest("hex");
}

export function isValidOtpFormat(otp: string) {
  return /^\d{6}$/.test(otp);
}

function hashesMatch(expectedHash: string, actualHash: string) {
  const expected = Buffer.from(expectedHash, "hex");
  const actual = Buffer.from(actualHash, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

// At most one code per user every 30 seconds. A live code counts, and so does one locked after
// five wrong guesses (it must not buy an instant replacement); one already used to sign in or
// reset, or voided because the email failed, does not. The user row lock makes two requests
// sent at once queue, so the second sees the first one's code and sends nothing.
export async function createEmailOtpForUser(userId: bigint) {
  const now = new Date();
  const cooldownStart = new Date(now.getTime() - OTP_RESEND_COOLDOWN_MS);
  const otp = generateEmailOtp();
  const expiresAt = new Date(now.getTime() + OTP_TTL_MS);

  const record = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR UPDATE`;
    const recentOtp = await tx.emailOtp.findFirst({
      where: { userId, createdAt: { gt: cooldownStart }, OR: [{ usedAt: null }, { attempts: { gte: OTP_MAX_ATTEMPTS } }] },
      select: { id: true },
    });
    if (recentOtp) {
      const error = new Error("OTP resend cooldown is active");
      (error as { status?: number }).status = 429;
      throw error;
    }

    await tx.emailOtp.updateMany({
      where: { userId, usedAt: null },
      data: { usedAt: now },
    });
    return tx.emailOtp.create({
      data: {
        userId,
        codeHash: hashEmailOtp(userId, otp),
        expiresAt,
      },
    });
  });

  return { otp, record };
}

export async function invalidateEmailOtp(id: string) {
  await prisma.emailOtp.update({
    where: { id },
    data: { usedAt: new Date() },
  }).catch(() => undefined);
}

export async function verifyEmailOtpForUser(userId: bigint, otp: string) {
  if (!isValidOtpFormat(otp)) throw new Error("Invalid verification code");

  const now = new Date();
  const record = await prisma.emailOtp.findFirst({
    where: { userId, usedAt: null },
    orderBy: { createdAt: "desc" },
  });

  if (!record || record.expiresAt <= now) {
    throw new Error("Invalid verification code");
  }

  // Spend the attempt before comparing, in one conditional update: Postgres re-checks
  // the WHERE under the row lock, so guesses sent at the same moment can't share one.
  const spent = await prisma.emailOtp.updateMany({
    where: { id: record.id, usedAt: null, attempts: { lt: OTP_MAX_ATTEMPTS } },
    data: { attempts: { increment: 1 } },
  });
  if (spent.count === 0) throw new Error("Invalid verification code");

  if (!hashesMatch(record.codeHash, hashEmailOtp(userId, otp))) {
    // The last attempt locks the code.
    await prisma.emailOtp.updateMany({
      where: { id: record.id, usedAt: null, attempts: { gte: OTP_MAX_ATTEMPTS } },
      data: { usedAt: now },
    });
    throw new Error("Invalid verification code");
  }

  // Of two correct submissions at once, only the one that marks the code used gets through.
  const used = await prisma.emailOtp.updateMany({
    where: { id: record.id, usedAt: null },
    data: { usedAt: now },
  });
  if (used.count === 0) throw new Error("Invalid verification code");
}