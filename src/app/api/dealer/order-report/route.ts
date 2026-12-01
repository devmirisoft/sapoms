import { NextResponse } from "next/server";
import { prisma } from "@/server/db/prisma";
import { requireAuth } from "@/server/auth/session";
import { findCatalogueEntry } from "@/lib/catalogue";
import { loadCatalogue } from "@/server/modules/products/catalogue";
import { buildDealerOrderReport, type ReportOrder } from "@/server/reports/dealerOrderReport";

export const runtime = "nodejs";

const day = (value: string | null) => (value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : undefined);

/** The signed-in dealer's order report. The dealer comes from the session, never the query. */
export async function GET(request: Request) {
  try {
    const actor = await requireAuth();
    if (!actor.dealerId) return NextResponse.json({ success: false, message: "Forbidden" }, { status: 403 });
    const params = new URL(request.url).searchParams;

    // Every order the dealer has placed: "not reordered lately" reads the whole history,
    // and one dealer's orders are few enough to roll up in memory.
    const [orders, { index }] = await Promise.all([
      prisma.order.findMany({
        where: { dealerId: actor.dealerId, status: { not: "DRAFT" } },
        select: {
          id: true, orderNumber: true, orderDate: true, status: true, acceptanceStatus: true, rsmApprovalStatus: true,
          fulfilmentStatus: true, finalPayableAmountPaise: true, acceptedAt: true, acceptanceReviewedAt: true, completedAt: true,
          rsmNote: true, acceptanceNote: true, cancellationReason: true,
          dispatches: { where: { status: "DISPATCHED" }, orderBy: { createdAt: "asc" }, take: 1, select: { createdAt: true } },
          items: {
            select: {
              productNameSnapshot: true, catalogueNumberSnapshot: true, skuSnapshot: true, categorySnapshot: true,
              totalPieces: true, finalAmountPaise: true,
              product: { select: { category: { select: { name: true } } } },
            },
          },
        },
      }),
      loadCatalogue(),
    ]);

    const rows: ReportOrder[] = orders.map((order) => {
      const acceptedAt = order.acceptanceStatus === "ACCEPTED" ? order.acceptedAt ?? order.acceptanceReviewedAt : null;
      return {
        id: order.id.toString(),
        orderNumber: order.orderNumber,
        orderDate: order.orderDate.toISOString(),
        status: order.status,
        acceptanceStatus: order.acceptanceStatus,
        rsmApprovalStatus: order.rsmApprovalStatus,
        fulfilmentStatus: order.fulfilmentStatus,
        valuePaise: Number(order.finalPayableAmountPaise),
        acceptedAt: acceptedAt?.toISOString() ?? null,
        firstDispatchAt: order.dispatches[0]?.createdAt.toISOString() ?? null,
        completedAt: order.completedAt?.toISOString() ?? null,
        rsmNote: order.rsmNote,
        acceptanceNote: order.acceptanceNote,
        cancellationReason: order.cancellationReason,
        lines: order.items.map((item) => {
          const catalogueNumber = (item.catalogueNumberSnapshot || item.skuSnapshot || "").trim();
          // Lines priced from the JSON catalogue carry no product row, so the catalogue names their category.
          const entry = catalogueNumber ? findCatalogueEntry(index, catalogueNumber) : null;
          return {
            productKey: (catalogueNumber || item.productNameSnapshot).toUpperCase(),
            product: item.productNameSnapshot,
            catalogueNumber,
            category: item.categorySnapshot || item.product?.category?.name || entry?.product.category || entry?.product.categories?.[0] || "Uncategorized",
            pieces: item.totalPieces,
            valuePaise: Number(item.finalAmountPaise),
          };
        }),
      };
    });

    return NextResponse.json(
      { success: true, data: buildDealerOrderReport(rows, { from: day(params.get("from")), to: day(params.get("to")) }) },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("[GET /api/dealer/order-report]", error);
    const status = error instanceof Error && error.message === "Unauthenticated" ? 401 : 500;
    return NextResponse.json({ success: false, message: "Order report unavailable" }, { status });
  }
}
