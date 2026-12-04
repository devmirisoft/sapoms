import { NextRequest, NextResponse } from "next/server";
import { requireAdminOnly } from "@/server/admin/admin-route";
import { listPaymentCorrections, reviewPaymentCorrection } from "@/lib/ledgerSystem";

export const runtime = "nodejs";

function failure(error: unknown, route: string, fallback: string) {
  console.error(`[${route} /api/admin/payment-corrections]`, error);
  const message = error instanceof Error ? error.message : fallback;
  const status = Number((error as { status?: unknown } | null)?.status)
    || (message === "Unauthenticated" ? 401 : message === "Forbidden" ? 403 : 500);
  return NextResponse.json({ success: false, message: status >= 500 ? fallback : message }, { status });
}

// ?view=history for reviewed requests; pending otherwise.
export async function GET(req: NextRequest) {
  try {
    const actor = await requireAdminOnly();
    const data = await listPaymentCorrections(actor, req.nextUrl.searchParams.get("view") ?? "pending");
    return NextResponse.json({ success: true, data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return failure(error, "GET", "Unable to load payment corrections.");
  }
}

// Body: { id, action: "approve" | "reject", note }
export async function PATCH(req: NextRequest) {
  try {
    const actor = await requireAdminOnly();
    const body = await req.json().catch(() => ({}));
    const result = await reviewPaymentCorrection(actor, body);
    return NextResponse.json({ success: true, ...result }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return failure(error, "PATCH", "Unable to review the correction.");
  }
}
