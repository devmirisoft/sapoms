import "server-only";

import { Prisma, Warehouse, type OrderStatus } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { rsmOrderScope } from "@/server/auth/sales-scope";
import { normalizedMtStatus, normalizedOrderStatus, type OrderFilters, type OrdersActor } from "@/lib/orderPagination";
import { summarizeOrderSettlement } from "@/lib/orderSettlement";
import { orderNumberSearch } from "@/lib/orderDisplay";
import { normalizeSku } from "@/lib/orderProductNotes.mjs";
import { collectOrderApprovalRemarks } from "@/lib/orderRemarks";
import { normalizeDispatchStatus, type DispatchStatus, type DispatchTrackingInfo, type OrderDispatchRecord } from "@/lib/orderDispatch";

const discountReviewSelect = {
  id: true,
  dealerId: true,
  rsmNote: true,
  rsmApprovalStatus: true,
  rsmReviewedByUserId: true,
  rsmReviewedByName: true,
  rsmReviewedAt: true,
  nsmNote: true,
  nsmApprovalStatus: true,
  nsmReviewedByUserId: true,
  nsmReviewedByName: true,
  nsmReviewedAt: true,
  adminNote: true,
  status: true,
  reviewedBy: { select: { adminProfile: { select: { displayName: true } } } },
} satisfies Prisma.CustomDiscountRequestSelect;

export const orderInclude = {
  dealer: {
    select: {
      id: true,
      businessName: true,
      dealerCode: true,
      phone: true,
      city: true,
      address: true,
      pincode: true,
      gstin: true,
      discountPercent: true,
      creditDays: true,
      // The admin warehouse tab matches any staff linked to the order, not just
      // the one stamped on it at creation time.
      staffAssignments: { where: { active: true }, select: { staff: { select: { warehouse: true } } } },
    },
  },
  assignedStaff: { select: { id: true, displayName: true, warehouse: true } },
  // The RSM an order waits on is its Sales Manager's parent RSM.
  salesManager: { select: { parentRsm: { select: { displayName: true } } } },
  items: { orderBy: { id: "asc" as const }, include: { dispatches: { select: { quantity: true } } } },
  // Bills carry paidAmountPaise, which is what wallet settlement moves. Without
  // them an order settled from advance still reads as fully unpaid.
  ledgerBills: { orderBy: { billDate: "desc" as const } },
  // Latest dispatch only, for the note shown on the order list.
  dispatches: { orderBy: { createdAt: "desc" as const }, take: 1, select: { remark: true, createdAt: true } },
  shipments: { orderBy: { createdAt: "asc" as const } },
  discountRequests: { orderBy: { id: "asc" as const }, select: discountReviewSelect },
  customDiscountReorderLogs: {
    orderBy: { id: "asc" as const },
    select: { request: { select: discountReviewSelect } },
  },
} satisfies Prisma.OrderInclude;

const orderDetailInclude = {
  ...orderInclude,
  items: { orderBy: { id: "asc" as const }, include: { dispatches: { orderBy: { createdAt: "asc" as const } }, productNotes: { orderBy: { updatedAt: "desc" as const } } } },
  notes: { orderBy: { updatedAt: "desc" as const } },
  productNotes: { orderBy: { updatedAt: "desc" as const } },
  summaryOverrides: { orderBy: { createdAt: "desc" as const } },
  overlays: { orderBy: { updatedAt: "desc" as const } },
  dispatches: { orderBy: { createdAt: "asc" as const } },
  walletTransactions: { orderBy: { createdAt: "desc" as const } },
} satisfies Prisma.OrderInclude;

// The dashboards only count and chart orders (view=summary), so they skip
// orderInclude's dozen relation queries: 4 round trips instead of 12. Items and
// their dispatches stay because mtstatus is read off the dispatch rows.
const orderSummarySelect = {
  id: true,
  legacyPhpId: true,
  orderNumber: true,
  dealerId: true,
  orderDate: true,
  grossAmountPaise: true,
  totalDiscountAmountPaise: true,
  finalPayableAmountPaise: true,
  status: true,
  acceptanceStatus: true,
  rsmApprovalStatus: true,
  fulfilmentStatus: true,
  dealer: { select: { businessName: true } },
  items: { select: { quantityPacks: true, packSize: true, dispatches: { select: { quantity: true } } } },
} satisfies Prisma.OrderSelect;

export type PostgresOrderRecord = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;
type PostgresOrderDetailRecord = Prisma.OrderGetPayload<{ include: typeof orderDetailInclude }>;
type PostgresOrderLike = PostgresOrderRecord | PostgresOrderDetailRecord;
type PostgresOrderSummaryRecord = Prisma.OrderGetPayload<{ select: typeof orderSummarySelect }>;

function text(value: unknown) {
  return String(value ?? "").trim();
}

function rupees(value: bigint) {
  return Number(value) / 100;
}

function percent(value: unknown) {
  return Number(value ?? 0);
}

// An RSM decline never reaches staff, so acceptanceStatus stays AWAITING; it is still a rejection.
function legacyAcceptance(order: { acceptanceStatus: string; rsmApprovalStatus: string }) {
  if (order.acceptanceStatus === "DECLINED" || order.rsmApprovalStatus === "DECLINED") return "2";
  if (order.acceptanceStatus === "ACCEPTED") return "1";
  return "0";
}

function legacyDeletion(status: string) {
  return status === "CANCELLED" ? "1" : "0";
}

function legacyOrderStatus(status: string) {
  if (status === "CANCELLED") return "cancelled";
  if (status === "COMPLETED") return "approved";
  if (status === "ACCEPTED" || status === "PROCESSING" || status === "READY" || status === "DISPATCHED") return "approved";
  return "pending";
}

// Dispatch progress, in the only three states the UI shows: nothing dispatched,
// some of it dispatched, all of it dispatched. Read off the dispatch rows rather
// than fulfilmentStatus, which a manual status change can move without anything
// actually leaving the warehouse.
type DispatchTotalsSource = { items?: Array<{ quantityPacks: number; packSize?: number; dispatches?: Array<{ quantity: number }> }> };

// Ordered vs dispatched across the whole order, in pieces (dispatch rows hold packs).
function orderDispatchPieces(order: DispatchTotalsSource) {
  return (order.items ?? []).reduce((totals, item) => {
    const packSize = Math.max(1, item.packSize ?? 1);
    const dispatchedPacks = (item.dispatches ?? []).reduce((packs, dispatch) => packs + dispatch.quantity, 0);
    return { ordered: totals.ordered + item.quantityPacks * packSize, dispatched: totals.dispatched + dispatchedPacks * packSize };
  }, { ordered: 0, dispatched: 0 });
}

function legacyFulfilment(order: DispatchTotalsSource) {
  const { ordered, dispatched } = orderDispatchPieces(order);
  if (dispatched <= 0) return "Pending";
  return dispatched >= ordered ? "Completed" : "Partial";
}

function orderIdentity(order: Pick<PostgresOrderRecord, "legacyPhpId" | "id">) {
  return order.legacyPhpId || order.id.toString();
}

// The fields of mapPostgresOrderToLegacy the dashboards read, computed the same way.
function mapPostgresOrderSummaryToLegacy(order: PostgresOrderSummaryRecord) {
  const orderId = orderIdentity(order);
  const dealerId = order.dealerId.toString();
  const orderDate = order.orderDate.toISOString();
  const discountAmount = rupees(order.totalDiscountAmountPaise);
  return {
    __source: "postgres",
    id: orderId,
    orderId,
    order_id: orderId,
    order_number: order.orderNumber,
    order_dealer: dealerId,
    orderdata_dealerid: dealerId,
    Dealer_Id: dealerId,
    Dealer_Name: order.dealer.businessName,
    order_date: orderDate,
    orderdata_datetime: orderDate,
    order_amount: rupees(order.grossAmountPaise),
    grossAmount: rupees(order.grossAmountPaise),
    grossAmountPaise: order.grossAmountPaise.toString(),
    order_discount: discountAmount,
    discountAmount,
    discountAmountPaise: order.totalDiscountAmountPaise.toString(),
    finalPayableAmount: rupees(order.finalPayableAmountPaise),
    finalPayableAmountPaise: order.finalPayableAmountPaise.toString(),
    status: order.status,
    order_status: legacyOrderStatus(order.status),
    accept_order: legacyAcceptance(order),
    rsmApprovalStatus: order.rsmApprovalStatus,
    rsm_approval_status: order.rsmApprovalStatus,
    acceptanceStatus: order.acceptanceStatus,
    acceptance_status: order.acceptanceStatus,
    fulfilmentStatus: order.fulfilmentStatus,
    fulfilment_status: order.fulfilmentStatus,
    mtstatus: legacyFulfilment(order),
    del_status: legacyDeletion(order.status),
  };
}

export function postgresOrderDedupeIds(order: PostgresOrderRecord) {
  return [order.id.toString(), order.orderNumber, order.legacyPhpId].map(text).filter(Boolean);
}

// One record per order line, aggregating its dispatch rows. Clients merge these
// onto the line items to show dispatched/left quantities and the line status, so
// every payload that carries dispatchRecords must use this shape.
type DispatchRowLike = { id?: bigint; quantity: number; remark?: string | null; status?: string; actorUserId?: bigint | null; actorRole?: string | null; createdAt?: Date; shipmentId?: bigint | null };

export function mapPostgresShipment(shipment: { id: bigint; dispatchPartner: string; trackingNumber: string | null; trackingLink: string | null }): DispatchTrackingInfo {
  return {
    id: shipment.id.toString(),
    dispatchPartner: shipment.dispatchPartner || null,
    trackingNumber: shipment.trackingNumber || null,
    trackingLink: shipment.trackingLink || null,
    dock: null,
  };
}

export function mapPostgresOrderDispatchRecords(order: PostgresOrderLike): OrderDispatchRecord[] {
  const orderId = orderIdentity(order);
  return (order.items ?? []).map((item) => {
    const dispatches = (item.dispatches ?? []) as DispatchRowLike[];
    const dispatchedQuantity = dispatches.reduce((sum, dispatch) => sum + dispatch.quantity, 0);
    // List queries select quantities only; the history is available on detail reads.
    const updates = dispatches.filter((dispatch) => dispatch.id !== undefined).map((dispatch) => ({
      id: dispatch.id!.toString(),
      quantity: dispatch.quantity,
      remark: dispatch.remark || "",
      status: normalizeDispatchStatus(dispatch.status),
      actorId: dispatch.actorUserId?.toString() || "",
      actorRole: dispatch.actorRole === "ADMIN" || dispatch.actorRole === "NSM" ? "admin" as const : "staff" as const,
      createdAt: dispatch.createdAt as Date,
      shipmentId: dispatch.shipmentId?.toString() ?? null,
    }));
    const currentStatus: DispatchStatus = dispatchedQuantity >= item.quantityPacks ? "successful" : dispatchedQuantity > 0 ? "dispatched" : "pending";
    return {
      id: `pg:${item.id.toString()}`,
      orderId,
      orderItemId: item.legacyPhpOrderItemId || item.id.toString(),
      sku: item.catalogueNumberSnapshot,
      normalizedSku: normalizeSku(item.catalogueNumberSnapshot),
      occurrence: 1,
      dealerId: order.dealerId.toString(),
      assignedStaffId: order.assignedStaffId?.toString() || null,
      orderedQuantity: item.quantityPacks,
      dispatchedQuantity,
      currentStatus,
      updates,
      createdAt: item.createdAt,
      updatedAt: updates.at(-1)?.createdAt ?? item.updatedAt,
    };
  });
}

export function mapPostgresOrderItemToLegacy(item: PostgresOrderLike["items"][number], order: PostgresOrderLike) {
  const orderId = orderIdentity(order);
  const itemId = item.legacyPhpOrderItemId || item.id.toString();
  return {
    __source: "postgres",
    id: itemId,
    orderdata_id: itemId,
    orderdata_orderid: orderId,
    order_id: orderId,
    order_number: order.orderNumber,
    orderdata_dealerid: order.dealerId.toString(),
    order_dealer: order.dealerId.toString(),
    Dealer_Id: order.dealerId.toString(),
    Dealer_Name: order.dealer.businessName,
    productname: item.productNameSnapshot,
    productName: item.productNameSnapshot,
    catNo: item.catalogueNumberSnapshot,
    catalogueNumber: item.catalogueNumberSnapshot,
    category: item.categorySnapshot || "",
    producQuanity: item.totalPieces,
    orderdata_item_quantity: String(item.quantityPacks),
    quantityPacks: item.quantityPacks,
    packs: item.quantityPacks,
    packSize: item.packSize,
    pack_size: item.packSize,
    pieces: item.totalPieces,
    totalPieces: item.totalPieces,
    unitPrice: rupees(item.unitPricePaise),
    packPrice: rupees(item.packPricePaise),
    order_amount: rupees(item.listPriceTotalPaise),
    grossAmount: rupees(item.listPriceTotalPaise),
    discountPercent: percent(item.discountPercent),
    saleDiscountPercent: percent(item.saleDiscountPercent),
    discountAmount: rupees(item.discountAmountPaise),
    discountAmountPaise: item.discountAmountPaise.toString(),
    finalAmount: rupees(item.finalAmountPaise),
    finalPayableAmount: rupees(item.finalAmountPaise),
    finalAmountPaise: item.finalAmountPaise.toString(),
    remarks: item.remarks || "",
    productNote: item.productNote || "",
    product_note: item.productNote || "",
    // Set when the product was disabled before this line shipped: qty and value are zeroed.
    productDisabledNote: item.disabledNote || "",
    priority: item.isPriority ? "1" : "0",
    isPriority: item.isPriority,
    status: order.status,
    order_status: legacyOrderStatus(order.status),
    accept_order: legacyAcceptance(order),
    rsmApprovalStatus: order.rsmApprovalStatus,
    rsm_approval_status: order.rsmApprovalStatus,
    rsmReviewedBy: order.rsmReviewedByName || "",
    rsm_reviewed_by: order.rsmReviewedByName || "",
    rsmReviewedAt: order.rsmReviewedAt?.toISOString?.() ?? null,
    rsm_reviewed_at: order.rsmReviewedAt?.toISOString?.() ?? null,
    rsmNote: order.rsmNote || "",
    rsm_note: order.rsmNote || "",
    settlement: summarizeOrderSettlement((order as { ledgerBills?: any[] }).ledgerBills, order.finalPayableAmountPaise),
    acceptanceStatus: order.acceptanceStatus,
    acceptance_status: order.acceptanceStatus,
    acceptanceNote: order.acceptanceNote || "",
    acceptance_note: order.acceptanceNote || "",
    acceptanceReviewedBy: order.acceptanceReviewedByName || "",
    acceptance_reviewed_by: order.acceptanceReviewedByName || "",
    acceptanceReviewedAt: order.acceptanceReviewedAt?.toISOString?.() ?? null,
    acceptance_reviewed_at: order.acceptanceReviewedAt?.toISOString?.() ?? null,
    fulfilmentStatus: order.fulfilmentStatus,
    fulfilment_status: order.fulfilmentStatus,
    mtstatus: legacyFulfilment(order),
    del_status: legacyDeletion(order.status),
    orderdata_datetime: order.orderDate.toISOString(),
  };
}

export function mapPostgresOrderToLegacy(order: PostgresOrderLike) {
  const orderId = orderIdentity(order);
  const discountAmount = rupees(order.totalDiscountAmountPaise);
  const finalPayableAmount = rupees(order.finalPayableAmountPaise);
  const discountReviews = [
    ...(order.discountRequests ?? []),
    ...(order.customDiscountReorderLogs ?? []).map(({ request }) => request),
  ].filter((request) => request.dealerId === order.dealerId);
  const row = {
    __source: "postgres",
    id: orderId,
    orderId,
    order_id: orderId,
    order_number: order.orderNumber,
    order_dealer: order.dealerId.toString(),
    orderdata_dealerid: order.dealerId.toString(),
    Dealer_Id: order.dealerId.toString(),
    Dealer_Name: order.dealer.businessName,
    Dealer_Dealercode: order.dealer.dealerCode || "",
    Dealer_Number: order.dealer.phone || "",
    Dealer_City: order.dealer.city || "",
    Dealer_Address: order.dealer.address || "",
    Dealer_Pincode: order.dealer.pincode || "",
    gst: order.dealer.gstin || "",
    creditdays: order.dealer.creditDays?.toString() || "",
    assignedstaff: order.assignedStaffId?.toString() || "",
    staffid: order.assignedStaffId?.toString() || "",
    staffname: order.assignedStaff?.displayName || "",
    rsmName: order.salesManager?.parentRsm?.displayName || "",
    staffwarehouse: order.assignedStaff?.warehouse || "",
    staffwarehouses: Array.from(new Set([
      order.assignedStaff?.warehouse,
      ...order.dealer.staffAssignments.map((assignment) => assignment.staff.warehouse),
    ].filter(Boolean))),
    order_date: order.orderDate.toISOString(),
    orderdata_datetime: order.orderDate.toISOString(),
    order_amount: rupees(order.grossAmountPaise),
    grossAmount: rupees(order.grossAmountPaise),
    grossAmountPaise: order.grossAmountPaise.toString(),
    order_discount: discountAmount,
    discountAmount,
    discountAmountPaise: order.totalDiscountAmountPaise.toString(),
    finalPayableAmount,
    finalPayableAmountPaise: order.finalPayableAmountPaise.toString(),
    baseDiscountPercent: percent(order.baseDiscountPercent),
    baseDiscountAmount: rupees(order.baseDiscountAmountPaise),
    additionalDiscountType: order.additionalDiscountType,
    additionalDiscountAmount: rupees(order.additionalDiscountAmountPaise),
    slabDiscountPercent: percent(order.slabDiscountPercent),
    slabDiscountAmount: rupees(order.slabDiscountAmountPaise),
    customDiscountAmount: rupees(order.customDiscountAmountPaise),
    totalDiscountPercent: percent(order.totalDiscountPercent),
    note: order.note || "",
    order_note: order.note || "",
    approvalRemarks: collectOrderApprovalRemarks(order, discountReviews),
    shipTo: order.shipTo || "",
    Dealer_shipto: order.shipTo || "",
    refNo: order.refNo || "",
    ref_no: order.refNo || "",
    priority: (order.items ?? []).some((item) => item.isPriority) ? "1" : "0",
    status: order.status,
    order_status: legacyOrderStatus(order.status),
    accept_order: legacyAcceptance(order),
    rsmApprovalStatus: order.rsmApprovalStatus,
    rsm_approval_status: order.rsmApprovalStatus,
    rsmReviewedBy: order.rsmReviewedByName || "",
    rsm_reviewed_by: order.rsmReviewedByName || "",
    rsmReviewedAt: order.rsmReviewedAt?.toISOString?.() ?? null,
    rsm_reviewed_at: order.rsmReviewedAt?.toISOString?.() ?? null,
    rsmNote: order.rsmNote || "",
    rsm_note: order.rsmNote || "",
    settlement: summarizeOrderSettlement((order as { ledgerBills?: any[] }).ledgerBills, order.finalPayableAmountPaise),
    acceptanceStatus: order.acceptanceStatus,
    acceptance_status: order.acceptanceStatus,
    acceptanceNote: order.acceptanceNote || "",
    acceptance_note: order.acceptanceNote || "",
    acceptanceReviewedBy: order.acceptanceReviewedByName || "",
    acceptance_reviewed_by: order.acceptanceReviewedByName || "",
    acceptanceReviewedAt: order.acceptanceReviewedAt?.toISOString?.() ?? null,
    acceptance_reviewed_at: order.acceptanceReviewedAt?.toISOString?.() ?? null,
    fulfilmentStatus: order.fulfilmentStatus,
    fulfilment_status: order.fulfilmentStatus,
    shipments: (order.shipments ?? []).map(mapPostgresShipment),
    dock: order.dock || "",
    dispatch_note: (order.dispatches ?? []).reduce<{ remark: string | null; createdAt: Date } | null>((latest, dispatch) => (!latest || dispatch.createdAt >= latest.createdAt ? dispatch : latest), null)?.remark || "",
    orderdata_item_quantity: String(orderDispatchPieces(order).ordered),
    readyquantity: String(orderDispatchPieces(order).dispatched),
    mtstatus: legacyFulfilment(order),
    del_status: legacyDeletion(order.status),
    productorder: (order.items ?? []).map((item) => mapPostgresOrderItemToLegacy(item, order)),
    items: (order.items ?? []).map((item) => mapPostgresOrderItemToLegacy(item, order)),
    dealer: order.dealer,
    assignedStaff: order.assignedStaff,
    orderNotes: "notes" in order ? order.notes : [],
    orderProductNotes: ("productNotes" in order ? order.productNotes : []).map((note) => ({
      ...note,
      id: note.id.toString(),
      orderId: note.orderId.toString(),
      orderItemId: note.orderItemId.toString(),
    })),
    summaryOverrides: ("summaryOverrides" in order ? order.summaryOverrides : []).map((override) => ({
      ...override,
      id: override.id.toString(),
      orderId: override.orderId.toString(),
      grossAmount: rupees(override.grossAmountPaise),
      discountAmount: rupees(override.discountAmountPaise),
      netPayableAmount: rupees(override.finalPayableAmountPaise),
    })),
    overlays: ("overlays" in order ? order.overlays : []).map((overlay) => ({ ...overlay, id: overlay.id.toString(), orderId: overlay.orderId.toString() })),
    dispatchRecords: mapPostgresOrderDispatchRecords(order),
    walletTransactions: ("walletTransactions" in order ? order.walletTransactions : []).map((transaction) => ({
      ...transaction,
      id: transaction.id.toString(),
      dealerId: transaction.dealerId.toString(),
      walletId: transaction.walletId.toString(),
      orderId: transaction.orderId?.toString() || null,
      amount: rupees(transaction.amountPaise),
      balanceBefore: rupees(transaction.balanceBeforePaise),
      balanceAfter: rupees(transaction.balanceAfterPaise),
    })),
  };
  return row;
}

/**
 * Which orders an actor sees. Orders flow as a reverse waterfall: the dealer's
 * Sales Manager (stamped on the order) sees it first, and its ASM and RSM see
 * it through that Sales Manager. Plain Staff only get it after RSM approval,
 * and only for their own warehouse.
 */
export async function actorWhere(actor: OrdersActor, assignedDealerIds: Array<string | number> = []): Promise<Prisma.OrderWhereInput> {
  if (actor.role === "dealer") return { dealerId: BigInt(actor.actorId) };
  if (actor.isRsm && actor.userId) return buildRsmOrderWhere(actor);
  if (actor.role === "staff") {
    const me = BigInt(actor.actorId);
    const assignedDealerBigInts = assignedDealerIds
      .map((id) => String(id ?? "").trim())
      .filter((id) => /^\d+$/.test(id))
      .map((id) => BigInt(id));
    const staffScope = {
      // A warehouse-pinned staff member only sees orders whose assigned staff
      // sits in the same warehouse; staff with no warehouse keep full scope.
      ...(actor.warehouse ? { assignedStaff: { warehouse: actor.warehouse as Warehouse } } : {}),
      OR: [
        { assignedStaffId: me },
        { salesManagerId: me },
        ...(actor.isAsm ? [{ salesManager: { parentAsmId: me } }] : []),
        ...(assignedDealerBigInts.length > 0 ? [{ dealerId: { in: assignedDealerBigInts } }] : []),
      ],
    } satisfies Prisma.OrderWhereInput;
    // Sales Manager and ASM sit above the RSM step; only plain Staff wait for it.
    return actor.isAsm || actor.isSalesManager ? staffScope : { rsmApprovalStatus: "ACCEPTED", ...staffScope };
  }
  // Accountant only sees orders that were accepted or have started dispatch.
  // Tagged staff / ticked regions narrow that to orders whose assigned Staff
  // is tagged or whose dealer is in a ticked region; with neither, every such order.
  if (actor.role === "accountant") {
    const accepted: Prisma.OrderWhereInput = { OR: [{ acceptanceStatus: "ACCEPTED" }, { fulfilmentStatus: { not: "PENDING" } }] };
    const tags = /^\d+$/.test(actor.actorId)
      ? await prisma.accountantProfile.findUnique({ where: { id: BigInt(actor.actorId) }, select: { taggedStaffIds: true, regions: true } })
      : null;
    if (!tags || (!tags.taggedStaffIds.length && !tags.regions.length)) return accepted;
    return {
      AND: [accepted, {
        OR: [
          ...(tags.taggedStaffIds.length ? [{ assignedStaffId: { in: tags.taggedStaffIds } }] : []),
          ...(tags.regions.length ? [{ dealer: { region: { in: tags.regions } } }] : []),
        ],
      }],
    };
  }
  return {};
}

// An RSM sees the orders pushed up its own chain: through its Sales Managers,
// else the dealer's ASM, else directly when the dealer has neither.
async function buildRsmOrderWhere(actor: OrdersActor): Promise<Prisma.OrderWhereInput> {
  return rsmOrderScope(BigInt(actor.actorId), BigInt(actor.userId ?? 0));
}

// legacyOrderStatus() reads these as "approved"; the rest, bar CANCELLED, as "pending".
const APPROVED_ORDER_STATUSES = ["ACCEPTED", "PROCESSING", "READY", "DISPATCHED", "COMPLETED"] satisfies OrderStatus[];
const PENDING_ORDER_WHERE: Prisma.OrderWhereInput = { status: { notIn: [...APPROVED_ORDER_STATUSES, "CANCELLED"] } };
const NO_ORDERS: Prisma.OrderWhereInput = { id: { in: [] } };
// legacyAcceptance() codes.
const ACCEPTED_FILTER: Record<string, Prisma.OrderWhereInput> = {
  "0": { acceptanceStatus: "AWAITING", rsmApprovalStatus: { not: "DECLINED" } },
  "1": { acceptanceStatus: "ACCEPTED", rsmApprovalStatus: { not: "DECLINED" } },
  "2": { OR: [{ acceptanceStatus: "DECLINED" }, { rsmApprovalStatus: "DECLINED" }] },
};

const isIdText = (value: string) => /^\d{1,18}$/.test(value);

// Start of a YYYY-MM-DD business day (India time), the calendar orderDate.js uses.
function istDayStart(date: string, addDays = 0) {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(date) ? Date.parse(`${date}T00:00:00+05:30`) : NaN;
  return Number.isFinite(time) ? new Date(time + addDays * 86_400_000) : null;
}

// The columns the order list shows, so search finds what the user can see.
function orderSearchWhere(query: string): Prisma.OrderWhereInput {
  const contains = { contains: query, mode: "insensitive" as const };
  return {
    OR: [
      ...(isIdText(query) ? [{ id: BigInt(query) }, { dealerId: BigInt(query) }] : []),
      { orderNumber: contains },
      { legacyPhpId: contains },
      { refNo: contains },
      { note: contains },
      { shipTo: contains },
      { shipments: { some: { OR: [{ trackingNumber: contains }, { dispatchPartner: contains }] } } },
      { dealer: { OR: [{ businessName: contains }, { dealerCode: contains }, { phone: contains }, { city: contains }] } },
      { assignedStaff: { displayName: contains } },
    ],
  };
}

// Dispatch progress comes from the dispatch rows (see legacyFulfilment), so ask
// SQL which orders have some or all of their pieces dispatched.
async function mtStatusWhere(value: string): Promise<Prisma.OrderWhereInput> {
  const mtStatus = normalizedMtStatus(value);
  const dispatched = Prisma.sql`SUM(d.quantity * GREATEST(i.pack_size, 1))`;
  const ordered = Prisma.sql`(SELECT COALESCE(SUM(oi.quantity_packs * GREATEST(oi.pack_size, 1)), 0) FROM order_items oi WHERE oi.order_id = d.order_id)`;
  const having = mtStatus === "Completed" ? Prisma.sql`${dispatched} > 0 AND ${dispatched} >= ${ordered}`
    : mtStatus === "Partial" ? Prisma.sql`${dispatched} > 0 AND ${dispatched} < ${ordered}`
    : Prisma.sql`${dispatched} > 0`;
  const rows = await prisma.$queryRaw<Array<{ id: bigint }>>`
    SELECT d.order_id AS id FROM order_item_dispatches d JOIN order_items i ON i.id = d.order_item_id
    GROUP BY d.order_id HAVING ${having}`;
  const ids = rows.map((row) => row.id);
  // ponytail: id list grows with dispatched orders; store dispatch progress on the order if this gets slow.
  return mtStatus === "Pending" ? { id: { notIn: ids } } : { id: { in: ids } };
}

// The order list filters (applyOrderFilters) as a database WHERE.
async function orderFilterWhere(filters: OrderFilters): Promise<Prisma.OrderWhereInput[]> {
  const and: Prisma.OrderWhereInput[] = [];
  const search = text(filters.search);
  if (search) and.push(orderSearchWhere(search));
  const orderNumber = orderNumberSearch(text(filters.orderId));
  if (orderNumber) {
    // What the list shows: a legacy order's PHP id, else the digits ending its own number
    // (DMS-1083), never the row id.
    const matches = await prisma.$queryRaw<Array<{ id: bigint }>>`
      SELECT id FROM orders WHERE ltrim(COALESCE(legacy_php_id, substring(order_number from '([0-9]+)$')), '0') ILIKE ${orderNumber.pattern}`;
    // ponytail: a short prefix returns many ids; add a stripped-number column + index if slow.
    and.push({ id: { in: matches.map((row) => row.id) } });
  }
  const dealerId = text(filters.targetDealerId);
  if (dealerId) and.push(isIdText(dealerId) ? { dealerId: BigInt(dealerId) } : NO_ORDERS);
  const warehouse = text(filters.warehouse);
  if (warehouse) {
    and.push((Object.values(Warehouse) as string[]).includes(warehouse)
      ? { OR: [{ assignedStaff: { warehouse: warehouse as Warehouse } }, { dealer: { staffAssignments: { some: { active: true, staff: { warehouse: warehouse as Warehouse } } } } }] }
      : NO_ORDERS);
  }
  if (filters.accepted) and.push(ACCEPTED_FILTER[filters.accepted] ?? NO_ORDERS);
  if (filters.orderStatus) {
    const status = normalizedOrderStatus(filters.orderStatus);
    and.push(status === "pending" ? PENDING_ORDER_WHERE : status === "approved" ? { status: { in: APPROVED_ORDER_STATUSES } } : NO_ORDERS);
  }
  if (filters.mtStatus) and.push(await mtStatusWhere(filters.mtStatus));
  const from = istDayStart(text(filters.dateFrom));
  if (from) and.push({ orderDate: { gte: from } });
  const toExclusive = istDayStart(text(filters.dateTo), 1);
  if (toExclusive) and.push({ orderDate: { lt: toExclusive } });
  if (filters.amountMin != null) and.push({ grossAmountPaise: { gte: BigInt(Math.round(filters.amountMin * 100)) } });
  if (filters.amountMax != null) and.push({ grossAmountPaise: { lte: BigInt(Math.round(filters.amountMax * 100)) } });
  return and;
}

// One page of the actor's orders, filtered and paged in the database.
export async function listPostgresOrderPage(input: {
  actor: OrdersActor;
  assignedDealerIds?: Array<string | number>;
  pendingOnly?: boolean;
  filters?: OrderFilters;
  page: number;
  pageSize: number;
  summary?: boolean;
}) {
  const where: Prisma.OrderWhereInput = {
    AND: [
      await actorWhere(input.actor, input.assignedDealerIds ?? []),
      { status: { not: "CANCELLED" } },
      ...(input.pendingOnly ? [PENDING_ORDER_WHERE] : []),
      ...(await orderFilterWhere(input.filters ?? {})),
    ],
  };
  const page = {
    where,
    orderBy: [{ orderDate: "desc" as const }, { id: "desc" as const }],
    skip: (input.page - 1) * input.pageSize,
    take: input.pageSize,
  };
  if (input.summary) {
    const [orders, total] = await Promise.all([
      prisma.order.findMany({ ...page, select: orderSummarySelect }),
      prisma.order.count({ where }),
    ]);
    return { rows: orders.map(mapPostgresOrderSummaryToLegacy), total };
  }
  const [orders, total] = await Promise.all([
    prisma.order.findMany({ ...page, include: orderInclude }),
    prisma.order.count({ where }),
  ]);
  return { rows: orders.map(mapPostgresOrderToLegacy), total };
}

export async function findPostgresOrderByLookupId(orderId: unknown) {
  const id = text(orderId);
  if (!id) return null;
  const numericId = /^\d+$/.test(id) ? BigInt(id) : null;
  return prisma.order.findFirst({
    where: {
      OR: [
        ...(numericId ? [{ id: numericId }] : []),
        { orderNumber: id },
        { legacyPhpId: id },
      ],
    },
    include: orderDetailInclude,
  });
}

// Detail views resolve one order at a time, so they cannot reuse the list
// query's where clause directly. Re-running that same clause against a single
// order id keeps /api/order-access identical to the list scope.
export async function isOrderInRsmScope(actor: OrdersActor, orderId: unknown) {
  if (!actor.isRsm || !actor.userId) return false;
  return isOrderInActorScope(actor, orderId);
}

export async function isOrderInActorScope(actor: OrdersActor, orderId: unknown, assignedDealerIds: Array<string | number> = []) {
  const id = text(orderId);
  if (!id) return false;
  const scopeWhere = await actorWhere(actor, assignedDealerIds);
  const numericId = /^\d+$/.test(id) ? BigInt(id) : null;
  const match = await prisma.order.findFirst({
    where: {
      AND: [
        scopeWhere,
        { OR: [...(numericId ? [{ id: numericId }] : []), { orderNumber: id }, { legacyPhpId: id }] },
      ],
    },
    select: { id: true },
  });
  return !!match;
}
