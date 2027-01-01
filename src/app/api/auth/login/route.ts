import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { compatibilityFailure, compatibilitySuccess } from "@/server/http/compat-response";
import { LoginLimitError, postgresAuthenticationProvider, normalizeLoginIdentifier } from "@/server/auth/providers/postgres-auth.provider";
import { createEmailOtpForUser, invalidateEmailOtp, isEmailOtpEnabled, requiresEmailOtp } from "@/server/auth/email-otp";
import { sendLoginOtp } from "@/server/auth/email";
import { createSessionForUser, setAuthCookies, writeAuthAuditLog } from "@/server/auth/session";
import type { AuthenticatedPostgresUser } from "@/server/auth/providers/postgres-auth.provider";

const loginSchema = z.object({
  email: z.string().trim().min(1),
  password: z.string().min(1),
  roletype: z.enum(["1", "2", "3", "4"]).optional(),
});

async function readLoginInput(request: NextRequest) {
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("multipart/form-data")) {
    const formData = await request.formData();
    return {
      email: formData.get("email"),
      password: formData.get("password"),
      roletype: formData.get("roletype") || undefined,
    };
  }
  return request.json();
}

function failed(message = "Invalid credentials", status = 401) {
  return NextResponse.json(compatibilityFailure(message), { status });
}

// 401 a wrong password with the tries left, 429 a timed lock, 423 a lock only a password reset opens.
function limitResponse({ kind, detail }: LoginLimitError) {
  if (kind === "reset_required") {
    return NextResponse.json({ ...compatibilityFailure("For your security, reset your password with Forgot Password to continue."), data: { lock: "reset_required" } }, { status: 423 });
  }
  if (kind === "locked") {
    const seconds = detail.retryAfter ?? 60;
    const minutes = Math.ceil(seconds / 60);
    const wait = seconds < 60 ? `${seconds} seconds` : `${minutes} minute${minutes === 1 ? "" : "s"}`;
    const message = detail.resetAfter
      ? `Too many wrong passwords. Login is locked for ${wait}, then you'll need to reset your password.`
      : `Too many wrong passwords. Try again in ${wait}.`;
    return NextResponse.json({ ...compatibilityFailure(message), data: { lock: "cooldown", retryAfter: seconds, resetAfter: Boolean(detail.resetAfter) } }, { status: 429 });
  }
  const left = detail.triesLeft ?? 0;
  const next = detail.lockMinutes === 1 ? "a 1-minute wait" : `a 5-minute lock${detail.resetAfter ? " and a password reset" : ""}`;
  return NextResponse.json({ ...compatibilityFailure(`Invalid credentials. ${left} ${left === 1 ? "try" : "tries"} left before ${next}.`), data: { triesLeft: left } }, { status: 401 });
}

function maskEmail(email: string) {
  const [local = "", domain = ""] = email.split("@");
  return `${local.slice(0, 2)}${"*".repeat(Math.max(local.length - 2, 1))}@${domain}`;
}

// Dealers, staff and NSMs get a second factor: a valid password alone never mints a session for them.
// Admins and accountants keep signing in with one step.
async function requireEmailOtp(actor: AuthenticatedPostgresUser, request: NextRequest, loginIdentifier: string) {
  let record: Awaited<ReturnType<typeof createEmailOtpForUser>>["record"] | undefined;
  try {
    const created = await createEmailOtpForUser(actor.userId);
    record = created.record;
    await sendLoginOtp(actor.email, created.otp);
  } catch (error) {
    // A live code is still in its resend cooldown, so the dealer already has one to type.
    if (Number((error as { status?: unknown }).status) === 429) {
      return NextResponse.json(compatibilitySuccess(
        { otpRequired: true, email: maskEmail(actor.email) },
        `A code was sent to ${maskEmail(actor.email)} in the last 30 seconds. Enter it, or wait to request a new one.`,
      ));
    }
    if (record) await invalidateEmailOtp(record.id);
    await writeAuthAuditLog({
      userId: actor.userId,
      role: actor.role,
      eventType: "EMAIL_OTP_SEND_FAILED",
      request,
      metadata: { loginIdentifier },
    });
    console.error("[POST /api/auth/login] OTP send failed", error);
    return NextResponse.json(compatibilityFailure("Unable to send your verification code. Try again."), { status: 503 });
  }

  await writeAuthAuditLog({
    userId: actor.userId,
    role: actor.role,
    eventType: "LOGIN_OTP_REQUIRED",
    request,
    metadata: { loginIdentifier },
  });
  return NextResponse.json(compatibilitySuccess(
    { otpRequired: true, email: maskEmail(actor.email) },
    `Enter the 6-digit code sent to ${maskEmail(actor.email)}.`,
  ));
}

function isDatabaseUnavailableError(error: unknown) {
  if (!(error instanceof Error)) return false;

  // P2021/P2022 mean the table or column the query needs is missing, i.e. an unapplied
  // migration. Reporting that as "Invalid credentials" sends everyone hunting passwords.
  const code = (error as { code?: unknown }).code;
  return (
    error.name === "PrismaClientInitializationError" ||
    code === "P2021" ||
    code === "P2022" ||
    error.message.includes("Can't reach database server") ||
    error.message.includes("Timed out fetching a new connection")
  );
}

export async function POST(request: NextRequest) {
  let loginIdentifier: string | undefined;
  let requestedRole: string | undefined;

  try {
    const parsed = loginSchema.safeParse(await readLoginInput(request));
    if (!parsed.success) return failed("Invalid login request", 400);

    loginIdentifier = normalizeLoginIdentifier(parsed.data.email);
    requestedRole = parsed.data.roletype;

    const actor = await postgresAuthenticationProvider.authenticate({
      email: parsed.data.email,
      password: parsed.data.password,
      roleType: parsed.data.roletype,
    });

    // A diagnostic password is issued by an admin to sign in as the dealer or staff
    // member, who has no access to that inbox, so it skips the emailed code.
    if (requiresEmailOtp(actor.role) && isEmailOtpEnabled() && !actor.diagnosticPasswordId) return requireEmailOtp(actor, request, loginIdentifier);

    const { accessToken, refreshToken } = await createSessionForUser(actor, request);
    const response = NextResponse.json(compatibilitySuccess(actor.profile));
    setAuthCookies(response, accessToken, refreshToken, request);
    return response;
  } catch (error) {
    if (!(error instanceof LoginLimitError)) console.error("[POST /api/auth/login]", error);
    await writeAuthAuditLog({
      eventType: "LOGIN_FAILED",
      action: "LOGIN_FAILED",
      entity: "USER",
      request,
      // Identity is unresolved at this point, so there is no actor to record.
      // Only the identifier that was tried is kept — never the submitted password.
      metadata: {
        loginIdentifier,
        requestedRole,
        ...(error instanceof LoginLimitError ? { limit: error.kind } : {}),
      },
    });
    if (error instanceof LoginLimitError) return limitResponse(error);
    if (isDatabaseUnavailableError(error)) {
      return failed("Authentication database is currently unavailable", 503);
    }
    return failed();
  }
}