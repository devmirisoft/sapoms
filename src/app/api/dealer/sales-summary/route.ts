import { NextResponse } from "next/server";
import { prisma } from "@/server/db/prisma";
import { requireAuth } from "@/server/auth/session";
import { day, resolveSalesFilters, rupees, summarizeSales } from "@/server/modules/admin-dashboard/sales-summary";
import { csvRow } from "@/lib/csv";

export const runtime = "nodejs";

/** The admin Sale Chart narrowed to the signed-in dealer. `format=csv` downloads their accepted orders. */
export async function GET(request: Request) {
  try {
    const actor = await requireAuth();
    if (!actor.dealerId) return NextResponse.json({ success: false, message: "Forbidden" }, { status: 403 });
    const params = new URL(request.url).searchParams;
    const resolved = await resolveSalesFilters({ from: params.get("from"), to: params.get("to") });
    // The dealer comes from the session, never the query, so bills and orders are only ever their own.
    const filters = { ...resolved, dealer: { id: actor.dealerId }, where: { ...resolved.where, dealerId: actor.dealerId } };

    if (params.get("format") !== "csv") {
      return NextResponse.json({ success: true, data: await summarizeSales(filters) }, { headers: { "Cache-Control": "no-store" } });
    }

    const orders = await prisma.order.findMany({
      where: filters.where,
      select: { orderNumber: true, orderDate: true, finalPayableAmountPaise: true },
      orderBy: { orderDate: "asc" },
    });
    const totalPaise = orders.reduce((sum, order) => sum + order.finalPayableAmountPaise, BigInt(0));
    const range = filters.from || filters.to
      ? `${filters.from ? day(filters.from) : "start"} to ${filters.to ? day(filters.to) : "today"}`
      : "All time";
    const csv = [
      csvRow(["Sales report"]),
      csvRow(["Date range", range]),
      csvRow(["Orders", orders.length]),
      csvRow(["Total (INR)", rupees(totalPaise)]),
      "",
      csvRow(["Order No", "Order Date", "Amount (INR)"]),
      ...orders.map((order) => csvRow([order.orderNumber, day(order.orderDate), rupees(order.finalPayableAmountPaise)])),
      "",
      csvRow(["", "Total", rupees(totalPaise)]),
    ].join("\r\n");
    const name = `sales-${range}`.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase();
    // The BOM keeps Excel on UTF-8.
    return new NextResponse(`﻿${csv}`, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${name}.csv"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    console.error("[GET /api/dealer/sales-summary]", error);
    const status = error instanceof Error && error.message === "Unauthenticated" ? 401 : 500;
    return NextResponse.json({ success: false, message: "Sales summary unavailable" }, { status });
  }
}
