import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/server/auth/session";
import {
  createTemporaryBill, editTemporaryBill, finalizeTemporaryBill, listTemporaryBills, searchTemporaryBillProducts,
} from "@/lib/temporaryLedgerBills";
import { temporaryBillError } from "@/lib/temporaryBill";

export const runtime = "nodejs";
type Params = { params: Promise<{ dealerId: string }> };
const headers = { "Cache-Control": "no-store" };

async function handle(work: () => Promise<unknown>) {
  try {
    return NextResponse.json({ success: true, data: await work() }, { headers });
  } catch (error) {
    const status = Number((error as { status?: number })?.status)
      || (error instanceof Error && error.message === "Unauthenticated" ? 401 : 500);
    if (status >= 500) console.error("[temporary ledger bills]", error);
    const message = status < 500 && error instanceof Error ? error.message : "Temporary bill request failed.";
    return NextResponse.json({ success: false, message }, { status, headers });
  }
}

async function readBody(request: NextRequest): Promise<Record<string, unknown>> {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw temporaryBillError("Invalid temporary bill request.");
  return body;
}

export function GET(request: NextRequest, { params }: Params) {
  return handle(async () => {
    const actor = await requireAuth();
    const { dealerId } = await params;
    const query = request.nextUrl.searchParams.get("q");
    return query === null ? listTemporaryBills(actor, dealerId) : searchTemporaryBillProducts(actor, dealerId, query);
  });
}

export function POST(request: NextRequest, { params }: Params) {
  return handle(async () => {
    const actor = await requireAuth();
    const { dealerId } = await params;
    return createTemporaryBill(actor, dealerId, await readBody(request));
  });
}

export function PATCH(request: NextRequest, { params }: Params) {
  return handle(async () => {
    const actor = await requireAuth();
    const { dealerId } = await params;
    const body = await readBody(request);
    return editTemporaryBill(actor, dealerId, String(body.draftId ?? ""), body);
  });
}

export function PUT(request: NextRequest, { params }: Params) {
  return handle(async () => {
    const actor = await requireAuth();
    const { dealerId } = await params;
    const body = await readBody(request);
    return finalizeTemporaryBill(actor, dealerId, String(body.draftId ?? ""), body);
  });
}
