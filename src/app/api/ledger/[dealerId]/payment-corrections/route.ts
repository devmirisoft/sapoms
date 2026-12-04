import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/server/auth/session";
import { getBillPayments, requestPaymentCorrection } from "@/lib/ledgerSystem";

export const runtime = "nodejs";

function failure(error: any, route: string, fallback: string) {
  console.error(`[${route} /api/ledger/[dealerId]/payment-corrections]`, error);
  const status = Number(error?.status) || (error?.message === "Unauthenticated" ? 401 : 500);
  return NextResponse.json({ success: false, message: status >= 500 ? fallback : error.message }, { status });
}

// The payments on one bill (?billId=), for the accountant to pick the one to correct.
export async function GET(req: NextRequest, { params }: { params: Promise<{ dealerId: string }> }) {
  try {
    const actor = await requireAuth();
    const { dealerId } = await params;
    const data = await getBillPayments(actor, dealerId, req.nextUrl.searchParams.get("billId") ?? "");
    return NextResponse.json({ success: true, data }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return failure(error, "GET", "Unable to load payments.");
  }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ dealerId: string }> }) {
  try {
    const actor = await requireAuth();
    const { dealerId } = await params;
    const body = await req.json().catch(() => ({}));
    const result = await requestPaymentCorrection(actor, dealerId, body);
    return NextResponse.json({ success: true, ...result }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return failure(error, "POST", "Unable to send the correction.");
  }
}
