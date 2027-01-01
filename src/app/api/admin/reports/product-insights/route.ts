import type { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import * as XLSX from "xlsx";
import { prisma } from "@/server/db/prisma";
import { requireAdmin } from "@/server/admin/admin-route";
import { adminErrorResponse } from "@/server/admin/admin-errors";
import { formatSalesRegionLabel } from "@/lib/salesRegions";
import { findCatalogueEntry, rankCatalogueMatches } from "@/lib/catalogue";
import { loadCatalogue } from "@/server/modules/products/catalogue";
import { cityName } from "@/server/modules/staff-dashboard-charts";
import {
  buildProductInsights,
  buildProductSearch,
  matchesCatNo,
  mainProductCategory,
  productSubcategory,
  DEALER_FILTER_KEYS,
  type DealerFilters,
  DIMENSIONS,
  type BilledLine,
  type Dimension,
  type FilterKey,
  type InsightFilters,
  type PlacePicks,
  type ProductInsights,
  type RankBy,
} from "@/server/reports/productInsights";

export const runtime = "nodejs";

const DETAIL_ROWS = 300;
const DEALER_FILTER_LABELS = {
  detailCategory: "Detail category",
  detailSubcategory: "Detail subcategory",
  detailProduct: "Detail product",
} as const;
const FILTER_KEYS: FilterKey[] = [...DIMENSIONS, "category", "product"];
const GROUP_LABEL: Record<Dimension, string> = { region: "Region", asm: "ASM", sm: "Sales Manager", city: "City", dealer: "Dealer" };

function parseDay(value: string | null) {
  return value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : null;
}

const itemSelect = {
  productNameSnapshot: true,
  catalogueNumberSnapshot: true,
  skuSnapshot: true,
  categorySnapshot: true,
  product: { select: { category: { select: { name: true } } } },
} satisfies Prisma.OrderItemSelect;

const orderSelect = {
  id: true, orderNumber: true, dealerId: true,
  dealer: { select: { businessName: true, city: true, state: true, region: true } },
  salesManager: { select: { id: true, displayName: true, staffRoleType: true, parentAsm: { select: { id: true, displayName: true } } } },
} satisfies Prisma.OrderSelect;

function lineDimensions(
  order: Prisma.OrderGetPayload<{ select: typeof orderSelect }>,
  item: Prisma.OrderItemGetPayload<{ select: typeof itemSelect }> | undefined,
  index: Awaited<ReturnType<typeof loadCatalogue>>["index"],
) {
  const catalogueNumber = (item?.catalogueNumberSnapshot || item?.skuSnapshot || "").trim();
  // Lines priced from the JSON catalogue carry no product row, so the catalogue names their category.
  const entry = catalogueNumber ? findCatalogueEntry(index, catalogueNumber) : null;
  const sm = order.salesManager;
  // A sales manager who is an ASM is their own ASM.
  const asm = sm?.staffRoleType === "ASM" ? sm : sm?.parentAsm;
  const category = item ? mainProductCategory(entry?.product, item.categorySnapshot, item.product?.category?.name) : "";
  return {
    orderId: order.id.toString(),
    orderNumber: order.orderNumber,
    dealerId: order.dealerId.toString(),
    dealer: order.dealer.businessName,
    city: cityName(order.dealer.city),
    state: cityName(order.dealer.state),
    regionKey: order.dealer.region ?? "none",
    region: order.dealer.region ? formatSalesRegionLabel(order.dealer.region) : "No region",
    smId: sm ? sm.id.toString() : "none",
    sm: sm?.displayName ?? "Unassigned",
    asmId: asm ? asm.id.toString() : "none",
    asm: asm?.displayName ?? "Unassigned",
    category,
    subcategory: item ? productSubcategory(category, entry?.product, item.categorySnapshot, item.product?.category?.name) : undefined,
    productKey: (catalogueNumber || item?.productNameSnapshot || "").toUpperCase(),
    product: item?.productNameSnapshot ?? "",
    catalogueNumber,
  };
}

async function loadOrders(from: Date | null, to: Date | null) {
  const where: Prisma.OrderWhereInput = {
    status: { notIn: ["DRAFT", "DECLINED", "CANCELLED"] },
    ...(from || to ? { orderDate: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
  };

  const [orders, { index }] = await Promise.all([
    prisma.order.findMany({
      where,
      select: { ...orderSelect, finalPayableAmountPaise: true, items: { select: { ...itemSelect, quantityPacks: true, packSize: true, finalAmountPaise: true } } },
    }),
    loadCatalogue(),
  ]);
  return orders.map((order) => ({
    payablePaise: order.finalPayableAmountPaise,
    lines: (order.items.length ? order.items : [undefined]).map((item) => ({
      ...lineDimensions(order, item, index),
      pieces: item ? item.quantityPacks * item.packSize : 0,
      valuePaise: Number(item?.finalAmountPaise ?? 0),
    })),
  }));
}

/** Dispatched quantities by dispatch date; `catNo` only narrows the query, matchesCatNo decides. */
async function loadDispatched(from: Date | null, to: Date | null, catNo = "") {
  const contains = { contains: catNo, mode: "insensitive" as const };
  const [rows, { index }] = await Promise.all([
    prisma.orderItemDispatch.findMany({
      where: {
        status: "DISPATCHED",
        ...(from || to ? { createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}),
        ...(catNo ? { orderItem: { OR: [{ catalogueNumberSnapshot: contains }, { skuSnapshot: contains }] } } : {}),
      },
      select: {
        quantity: true,
        order: { select: orderSelect },
        orderItem: { select: { ...itemSelect, packSize: true, quantityPacks: true, finalAmountPaise: true } },
      },
    }),
    loadCatalogue(),
  ]);
  return rows.map(({ order, orderItem, quantity }) => ({
    ...lineDimensions(order, orderItem, index),
    pieces: quantity * orderItem.packSize,
    valuePaise: dispatchedValue(orderItem, quantity),
  }));
}

/** Whether the catalogue has this number, and the closest numbers if it doesn't. */
async function lookUpCatNo(catNo: string) {
  const { products } = await loadCatalogue();
  const numbers = new Map<string, { sku: string; name: string; searchSku: string; searchText: string }>();
  for (const product of products) {
    for (const { sku, name } of product.variants?.length ? product.variants : [product]) {
      if (sku) numbers.set(sku, { sku, name: name || product.name || "", searchSku: sku.toLowerCase(), searchText: "" });
    }
  }
  const options = Array.from(numbers.values());
  const known = options.some(({ sku }) => matchesCatNo(sku, catNo));
  return {
    known,
    suggestions: known ? [] : rankCatalogueMatches(options, catNo).matches.slice(0, 8).map(({ sku, name }) => ({ sku, name })),
  };
}

async function loadStages(from: Date | null, to: Date | null) {
  const range = { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) };
  const hasRange = from !== null || to !== null;
  const [accepted, dispatched, { index }] = await Promise.all([
    prisma.orderItem.findMany({
      where: {
        order: {
          acceptanceStatus: "ACCEPTED",
          status: { notIn: ["DRAFT", "DECLINED", "CANCELLED"] },
          ...(hasRange ? { acceptedAt: range } : {}),
        },
      },
      select: { ...itemSelect, quantityPacks: true, packSize: true, finalAmountPaise: true, order: { select: orderSelect } },
    }),
    loadDispatched(from, to),
    loadCatalogue(),
  ]);

  return {
    accepted: accepted.map((item) => ({
      ...lineDimensions(item.order, item, index),
      pieces: item.quantityPacks * item.packSize,
      valuePaise: Number(item.finalAmountPaise),
    })),
    dispatched,
  };
}

function dispatchedValue(item: { finalAmountPaise: bigint; quantityPacks: number }, quantity: number) {
  return item.quantityPacks > 0 ? (Number(item.finalAmountPaise) * quantity) / item.quantityPacks : 0;
}

/**
 * Sold means billed: the dispatched quantities on shipments linked to a ledger bill,
 * dated by the bill. Bills with no linked shipment can't be split into products.
 */
async function loadBilledLines(from: Date | null, to: Date | null): Promise<BilledLine[]> {
  const billDate = { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) };
  // ponytail: every billed line in the range is rolled up in memory, which keeps each
  // dropdown in step with the others. Push the grouping into SQL if a range gets huge.
  const [rows, { index }] = await Promise.all([
    prisma.orderItemDispatch.findMany({
      where: {
        status: "DISPATCHED",
        shipment: { ledgerBillId: { not: null }, ...(from || to ? { ledgerBill: { billDate } } : {}) },
      },
      select: {
        quantity: true,
        shipment: { select: { ledgerBill: { select: { billDate: true } } } },
        orderItem: { select: { ...itemSelect, packSize: true, quantityPacks: true, finalAmountPaise: true } },
        order: { select: orderSelect },
      },
    }),
    loadCatalogue(),
  ]);

  return rows.flatMap((row) => {
    const bill = row.shipment?.ledgerBill;
    if (!bill) return [];
    const { orderItem: item, order } = row;
    return [{
      ...lineDimensions(order, item, index),
      billDate: bill.billDate.toISOString().slice(0, 10),
      pieces: row.quantity * item.packSize,
      valuePaise: dispatchedValue(item, row.quantity),
    }];
  });
}

function workbook(result: ProductInsights, scope: string[][], groupBy: Dimension, unlinked: { count: number; amount: number }) {
  const book = XLSX.utils.book_new();
  const sheet = (name: string, rows: (string | number)[][]) => XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), name);
  const { totals } = result;
  sheet("Summary", [
    ["Product Insights — billed quantities"],
    ...scope,
    [],
    ["Pieces accepted (by acceptance date)", result.acceptedPieces],
    ["Pieces dispatched (by dispatch date)", result.dispatchedPieces],
    ["Pieces billed", totals.pieces],
    ["Total orders (by order date)", result.totalOrders],
    ["Billed orders (by bill date)", totals.orders],
    ["Total sales (INR, ex-GST)", totals.value],
    ["Products", totals.products],
    [],
    ["Bills in range not linked to a shipment (not in product figures)", unlinked.count],
    ["Their bill amount (INR)", unlinked.amount],
  ]);
  sheet("Categories", [
    ["Main category", "Pieces ordered", "Ordered net value (INR)", "Orders", "Dealers", "Share %"],
    ...result.categories.map((row) => [row.label, row.pieces, row.value, row.orders, row.dealers, row.share]),
  ]);
  sheet("Products", [
    ["Product", "Main category", "Pieces billed", "Billed net value (INR)", "Orders", "Dealers"],
    ...result.products.all.map((row) => [row.label, row.category, row.pieces, row.value, row.orders, row.dealers]),
  ]);
  sheet(`By ${GROUP_LABEL[groupBy]}`, [
    [GROUP_LABEL[groupBy], "Pieces", "Net value (INR)", "Orders", "Dealers", "Top product", "Top main category"],
    ...result.leaderboard.map((row) => [row.label, row.pieces, row.value, row.orders, row.dealers, row.topProduct, row.topCategory]),
  ]);
  sheet("Detail", [
    ["Dealer name", "SM", "Region", "Total sales value (TSV)", "Total orders", "Value of all orders"],
    ...result.detail.map((row) => [row.dealer, row.sm, row.region, row.totalSales, row.totalOrders, row.orderValue]),
  ]);
  return XLSX.write(book, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

export async function GET(request: Request) {
  try {
    await requireAdmin();
    const params = new URL(request.url).searchParams;
    const from = parseDay(params.get("from"));
    const to = parseDay(params.get("to"));
    if (to) to.setUTCHours(23, 59, 59, 999);
    const filters: InsightFilters = Object.fromEntries(
      FILTER_KEYS.flatMap((key) => {
        const value = String(params.get(key) ?? "").trim().slice(0, 200);
        return value ? [[key, value]] : [];
      }),
    );
    const dealerFilters: DealerFilters = Object.fromEntries(DEALER_FILTER_KEYS.flatMap((key) => {
      const value = params.get(key)?.trim().slice(0, 200);
      return value ? [[key, value]] : [];
    }));
    const detailSearch = params.get("detailSearch")?.trim().slice(0, 200) ?? "";
    const groupBy = (DIMENSIONS as readonly string[]).includes(params.get("groupBy") ?? "") ? (params.get("groupBy") as Dimension) : "region";
    const rankBy: RankBy = params.get("rankBy") === "value" ? "value" : "pieces";

    const catNo = params.get("catNo")?.trim().slice(0, 200) ?? "";
    if (catNo) {
      const pick = (key: string) => params.get(key)?.trim().slice(0, 200) ?? "";
      const picks: PlacePicks = { region: pick("pickRegion"), state: pick("pickState"), city: pick("pickCity") };
      const search = buildProductSearch(await loadDispatched(from, to, catNo), { catNo, filters, picks, rankBy });
      const lookup = search.places.region.length ? { known: true, suggestions: [] } : await lookUpCatNo(catNo);
      return NextResponse.json({ success: true, data: { ...search, ...lookup } }, { headers: { "Cache-Control": "no-store" } });
    }

    const [lines, unlinkedBills, orders, stages] = await Promise.all([
      loadBilledLines(from, to),
      prisma.ledgerBill.aggregate({
        where: { shipments: { none: {} }, ...(from || to ? { billDate: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}) },
        _sum: { billAmountPaise: true },
        _count: { _all: true },
      }),
      loadOrders(from, to),
      loadStages(from, to),
    ]);
    const result = buildProductInsights(lines, filters, { groupBy, rankBy, orders, stages, dealerFilters });
    if (detailSearch) {
      const needle = detailSearch.toLowerCase();
      result.detail = result.detail.filter(({ dealer, sm, region }) =>
        [dealer, sm, region].some((value) => value.toLowerCase().includes(needle)));
    }
    const unlinked = {
      count: unlinkedBills._count._all,
      amount: Math.round(Number(unlinkedBills._sum.billAmountPaise ?? BigInt(0)) / 100),
    };

    if (params.get("format") === "xlsx") {
      const range = from || to ? `${params.get("from") || "start"} to ${params.get("to") || "today"}` : "All time";
      const scope = [
        ["Date range", range],
        ["Ranked by", rankBy === "value" ? "Net value" : "Pieces"],
        ...FILTER_KEYS.filter((key) => filters[key]).map((key) => [key === "sm" ? "Sales Manager" : key === "category" ? "Main category" : key[0].toUpperCase() + key.slice(1), result.filterLabels[key] ?? ""]),
        ...DEALER_FILTER_KEYS.flatMap((key) => {
          const value = dealerFilters[key];
          if (!value) return [];
          const label = result.dealerOptions[key].find((option) => option.key === value)?.label ?? value;
          return [[DEALER_FILTER_LABELS[key], label]];
        }),
        ...(detailSearch ? [["Dealer search", detailSearch]] : []),
      ];
      const name = `product-insights-${range}`.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase();
      return new NextResponse(new Uint8Array(workbook(result, scope, groupBy, unlinked)), {
        headers: {
          "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          "Content-Disposition": `attachment; filename="${name}.xlsx"`,
          "Cache-Control": "no-store",
        },
      });
    }

    const { products, detail, ...rest } = result;
    return NextResponse.json(
      {
        success: true,
        data: {
          ...rest,
          groupBy,
          rankBy,
          products: { top: products.top, bottom: products.bottom },
          detail: detail.slice(0, DETAIL_ROWS),
          detailTotal: detail.length,
          unlinked,
        },
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("[GET /api/admin/reports/product-insights]", error);
    return adminErrorResponse(error, "Product insights are temporarily unavailable");
  }
}
