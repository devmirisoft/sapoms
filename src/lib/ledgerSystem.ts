import "server-only";

import { OrderAcceptanceStatus, OrderFulfilmentStatus, OrderStatus, Prisma, WalletTransactionType } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import type { AuthActor } from "@/server/auth/session";
import { isAdminLike, isStaffLike, staffTeamWhere } from "@/server/auth/sales-scope";
import { applyWalletChange, fromPaise, roundMoney, toPaise } from "@/lib/postgresWallet";
import { mapPostgresOrderToLegacy, orderInclude as sharedOrderInclude } from "@/lib/postgresOrders";
import { AUDIT_ACTION, AUDIT_ENTITY } from "@/lib/auditActions";
import { displayOrderNumber, formatDisplayOrderNumber } from "@/lib/orderDisplay";
import { createAuditLog } from "@/server/audit/audit-log";
import { dealerTerms } from "@/lib/dealerCreditLimit";
import type { TemporaryBillItem } from "@/lib/temporaryBill";
import { correctedPaidPaise } from "@/lib/paymentCorrection";
import { applyWalletAdjustment } from "@/lib/postgresWallet";

export type LedgerOrderState = "Awaiting" | "SupposedToGo" | "SentAndSettled";

export type AccountBookSummary = {
  booked: number;
  bookedCount: number;
  sentAndSettled: number;
  sentAndSettledCount: number;
  supposedToGo: number;
  supposedToGoCount: number;
  awaiting: number;
  awaitingCount: number;
};

// Built from the shared include so mapPostgresOrderToLegacy always gets every
// relation it reads; only the dealer's user is added for the ledger.
const orderInclude = {
  ...sharedOrderInclude,
  dealer: { select: { ...sharedOrderInclude.dealer.select, user: { select: { email: true, status: true } } } },
} satisfies Prisma.OrderInclude;

type LedgerClient = Pick<Prisma.TransactionClient, "dealerProfile" | "dealerStaffAssignment" | "order" | "dealerWallet" | "walletTransaction" | "$executeRaw">;
type LedgerOrder = Prisma.OrderGetPayload<{ include: typeof orderInclude }>;
type LedgerBillRecord = {
  id: bigint
  dealerId: bigint
  orderId?: bigint | null
  orderNumber: string
  billNumber?: string | null
  isStandalone: boolean
  billAmountPaise: bigint | number | null
  gstPercent?: Prisma.Decimal | number | string | null
  billDate: Date | string
  pdfName?: string | null
  pdfUrl?: string | null
  pdfFiles?: Prisma.JsonValue
  paidAmountPaise: bigint | number | null
  lastPaymentDate?: Date | string | null
  extraCreditDays?: number | null
  debitNotePaise?: bigint | number | null
  debitNoteReason?: string | null
  creditNotePaise?: bigint | number | null
  creditNoteReason?: string | null
  createdAt: Date
  updatedAt: Date
  temporaryBill?: { items: Array<Omit<TemporaryBillItem, "variantId"> & { variantId: bigint }> } | null
}
type DealerRecord = Prisma.DealerProfileGetPayload<{ include: { user: { select: { email: true; status: true } }; wallet: true } }>;

function parseBigIntId(value: unknown, label = "id") {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) throw Object.assign(new Error(`Invalid ${label}.`), { status: 400 });
  return BigInt(text);
}

function parseDateOnly(value: unknown, label: string) {
  const text = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw Object.assign(new Error(`Valid ${label} is required.`), { status: 400 });
  const parsed = new Date(`${text}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) throw Object.assign(new Error(`Valid ${label} is required.`), { status: 400 });
  return parsed;
}

function normalizeDateOnly(value: Date | string | null | undefined) {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString().slice(0, 10);
}

function money(value: bigint | number | null | undefined) {
  return fromPaise(value ?? 0);
}

function normalizeDealer(dealer: DealerRecord | LedgerOrder["dealer"], wallet?: { balancePaise?: bigint | null; status?: string | null } | null) {
  return {
    Dealer_Id: dealer.id.toString(),
    Dealer_Name: dealer.businessName ?? "",
    Dealer_Email: "user" in dealer ? dealer.user?.email ?? "" : "",
    Dealer_Number: dealer.phone ?? "",
    Dealer_Address: dealer.address ?? "",
    Dealer_City: dealer.city ?? "",
    Dealer_Pincode: dealer.pincode ?? "",
    Dealer_Dealercode: dealer.dealerCode ?? "",
    creditdays: dealer.creditDays ?? "",
    walletBalance: money(wallet?.balancePaise ?? 0),
    // Same advance/credit signal the dealer list uses (dealers.mapper.ts).
    walletStatus: wallet?.status === "ACTIVE" ? "active" : "inactive",
  };
}

export type LedgerBillPdf = {
  name: string
  url: string
  downloadUrl?: string
  publicId?: string
  bytes?: number
}

// Cloudinary serves raw files inline; fl_attachment flips it to a download.
function attachmentUrl(url: string) {
  return url.includes("/upload/") ? url.replace("/upload/", "/upload/fl_attachment/") : url;
}

export function parseLedgerBillPdfs(value: unknown): LedgerBillPdf[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as Record<string, unknown>;
    const url = String(record.url ?? "").trim();
    if (!url) return [];
    const name = String(record.name ?? "").trim() || "Bill PDF";
    const downloadUrl = String(record.downloadUrl ?? "").trim() || attachmentUrl(url);
    const publicId = String(record.publicId ?? "").trim();
    const bytes = Number(record.bytes ?? 0);
    return [{ name, url, downloadUrl, ...(publicId ? { publicId } : {}), ...(Number.isFinite(bytes) && bytes > 0 ? { bytes } : {}) }];
  });
}

// Bills saved before multi-file uploads only carry pdfName / pdfUrl.
function ledgerBillPdfs(bill: LedgerBillRecord): LedgerBillPdf[] {
  const stored = parseLedgerBillPdfs(bill.pdfFiles);
  if (stored.length > 0) return stored;
  if (!bill.pdfUrl) return [];
  const url = bill.pdfUrl;
  return [{ name: bill.pdfName || "Bill PDF", url, downloadUrl: attachmentUrl(url) }];
}

// A bill stores each of its orders as the order's legacy id or row id (recordLedgerBill),
// which is how bills are matched; staff know an order by its number, so that is shown.
// Maps that stored key to the number as displayed.
type OrderNumbers = Map<string, string>;

function orderNumbersOf(orders: Array<{ id: bigint; legacyPhpId: string | null; orderNumber: string; orderDate: Date }>): OrderNumbers {
  return new Map(orders.map((order) => [
    order.legacyPhpId || order.id.toString(),
    displayOrderNumber({ order_number: order.orderNumber, order_date: order.orderDate }),
  ]));
}

async function dealerOrderNumbers(client: Pick<Prisma.TransactionClient, "order">, dealerId: bigint) {
  return orderNumbersOf(await client.order.findMany({ where: { dealerId }, select: { id: true, legacyPhpId: true, orderNumber: true, orderDate: true } }));
}

function orderLabel(storedOrders: string, numbers: OrderNumbers) {
  return storedOrders.split(",").map((key) => key.trim()).filter(Boolean)
    .map((key) => numbers.get(key) ?? formatDisplayOrderNumber(key)).join(", ");
}

export function normalizeLedgerBill(bill: LedgerBillRecord, numbers: OrderNumbers) {
  return {
    id: bill.id.toString(),
    dealerId: bill.dealerId.toString(),
    orderId: bill.orderId?.toString() || "",
    orderNumber: bill.orderNumber,
    orderLabel: orderLabel(bill.orderNumber, numbers),
    isStandalone: bill.isStandalone,
    billNumber: bill.billNumber || "",
    billAmount: money(bill.billAmountPaise),
    gstPercent: Number(bill.gstPercent ?? 0),
    billDate: normalizeDateOnly(bill.billDate) || "",
    pdfName: bill.pdfName || "Bill PDF pending",
    pdfUrl: bill.pdfUrl || undefined,
    pdfFiles: ledgerBillPdfs(bill),
    paidAmount: money(bill.paidAmountPaise),
    debitNote: money(bill.debitNotePaise),
    debitNoteReason: bill.debitNoteReason || "",
    creditNote: money(bill.creditNotePaise),
    creditNoteReason: bill.creditNoteReason || "",
    lastPaymentDate: normalizeDateOnly(bill.lastPaymentDate),
    extraCreditDays: bill.extraCreditDays ?? 0,
    createdAt: bill.createdAt.toISOString(),
    updatedAt: bill.updatedAt.toISOString(),
    ...(bill.temporaryBill && {
      items: bill.temporaryBill.items.map(({ variantId, productName, catalogueNumber, packSize, quantityPacks }) => ({
        variantId: variantId.toString(), productName, catalogueNumber, packSize, quantityPacks,
      })),
    }),
  };
}

type LedgerOrderStatus = Pick<LedgerOrder, "status" | "acceptanceStatus" | "fulfilmentStatus">;

function classifyPostgresOrder(order: LedgerOrderStatus): LedgerOrderState | null {
  if (order.status === OrderStatus.CANCELLED || order.acceptanceStatus === OrderAcceptanceStatus.DECLINED) return null;
  if (order.acceptanceStatus !== OrderAcceptanceStatus.ACCEPTED) return "Awaiting";
  if (order.fulfilmentStatus === OrderFulfilmentStatus.COMPLETED || order.status === OrderStatus.COMPLETED) return "SentAndSettled";
  return "SupposedToGo";
}

function isLedgerOrder(order: LedgerOrderStatus) {
  const state = classifyPostgresOrder(order);
  if (state !== "SupposedToGo") return state !== null;
  return order.fulfilmentStatus !== OrderFulfilmentStatus.PENDING && order.fulfilmentStatus !== OrderFulfilmentStatus.IN_PROCESS;
}

/* The advance->credit closing debit and the settlement credits that draw it
   down are internal movements of money the dealer had already paid. Counting
   either one would swing the dealer's outstanding by the residual, so they are
   excluded from the ledger totals entirely. */
export function isSettlementTransaction(metadata: Prisma.JsonValue | null | undefined) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  const meta = metadata as Record<string, unknown>;
  return Boolean(meta.walletSettlementClosing) || Boolean(meta.walletSettlementApplication);
}

export function ledgerTransactionDirection(type: WalletTransactionType, metadata: Prisma.JsonValue | null | undefined, orderId?: bigint | null) {
  if (type === WalletTransactionType.CREDIT || type === WalletTransactionType.REFUND) return "credit";
  if (type === WalletTransactionType.ORDER_DEBIT && orderId) return "credit";
  if (type === WalletTransactionType.ADJUSTMENT) {
    const direction = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? String((metadata as Record<string, unknown>).direction ?? "credit") : "credit";
    return direction === "debit" ? "debit" : "credit";
  }
  return "debit";
}

function walletLedgerTransaction(tx: Prisma.WalletTransactionGetPayload<{ include: { order: true } }>, numbers: OrderNumbers, forDealer = false) {
  const direction = ledgerTransactionDirection(tx.type, tx.metadata, tx.orderId);
  const amount = money(tx.amountPaise);
  // A payment against a bill falls back to the bill's stored orders as its reference.
  const meta = (tx.metadata ?? {}) as Record<string, unknown>;
  const billReference = Boolean(meta.ledgerPayment) && tx.reference !== null && tx.reference === meta.orderNumber;
  // A settlement note is one entry seen from both sides: the accountant issues
  // a credit note, the dealer books it as a debit note.
  const settlementNote = Boolean((tx.metadata as Record<string, unknown> | null)?.creditNote) ? (forDealer ? "Debit note" : "Credit note") : "";
  const narration = tx.note || tx.reference || String(tx.type).toLowerCase().replace(/_/g, " ");
  return {
    id: tx.id.toString(),
    debit: direction === "debit" ? amount : 0,
    credit: direction === "credit" ? amount : 0,
    narration: settlementNote ? `${settlementNote} - ${narration}` : narration,
    date: Array.isArray(meta.corrections) && metaDate(meta.paymentDate) ? `${meta.paymentDate}T00:00:00.000Z` : tx.createdAt.toISOString(),
    invoice: (billReference ? orderLabel(tx.reference ?? "", numbers) : tx.reference) || tx.order?.orderNumber || tx.orderId?.toString() || "",
    mode: settlementNote.toLowerCase() || String(tx.type).toLowerCase().replace(/_/g, " "),
    type: String(tx.type).toLowerCase(),
  };
}

function summarizeOrders(orders: Array<LedgerOrderStatus & Pick<LedgerOrder, "finalPayableAmountPaise">>): AccountBookSummary {
  let bookedPaise = BigInt(0);
  let sentAndSettledPaise = BigInt(0);
  let supposedToGoPaise = BigInt(0);
  let awaitingPaise = BigInt(0);
  const counts = { bookedCount: 0, sentAndSettledCount: 0, supposedToGoCount: 0, awaitingCount: 0 };

  for (const order of orders) {
    const state = classifyPostgresOrder(order);
    if (state === null) continue;
    bookedPaise += order.finalPayableAmountPaise;
    counts.bookedCount += 1;
    if (state === "Awaiting") { awaitingPaise += order.finalPayableAmountPaise; counts.awaitingCount += 1; }
    else if (state === "SupposedToGo") { supposedToGoPaise += order.finalPayableAmountPaise; counts.supposedToGoCount += 1; }
    else { sentAndSettledPaise += order.finalPayableAmountPaise; counts.sentAndSettledCount += 1; }
  }

  return {
    booked: money(bookedPaise),
    sentAndSettled: money(sentAndSettledPaise),
    supposedToGo: money(supposedToGoPaise),
    awaiting: money(awaitingPaise),
    ...counts,
  };
}

export function summarizeWalletForLedger(transactions: Array<{ type: WalletTransactionType; amountPaise: bigint; metadata: Prisma.JsonValue | null; orderId?: bigint | null }>) {
  return transactions.reduce((totals, tx) => {
    if (isSettlementTransaction(tx.metadata)) return totals;
    const amount = toPaise(money(tx.amountPaise));
    if (ledgerTransactionDirection(tx.type, tx.metadata, tx.orderId) === "credit") totals.creditPaise += amount;
    else totals.debitPaise += amount;
    return totals;
  }, { creditPaise: BigInt(0), debitPaise: BigInt(0) });
}

export function calculateLedgerSummary(
  orders: Array<{ status: OrderStatus; acceptanceStatus: OrderAcceptanceStatus; fulfilmentStatus: OrderFulfilmentStatus; finalPayableAmountPaise: bigint }>,
  transactions: Array<{ type: WalletTransactionType; amountPaise: bigint; metadata: Prisma.JsonValue | null; orderId?: bigint | null }>,
  // Count the full amount of standalone invoices and only the adjustments for order-linked bills.
  invoiceAdjustmentPaise = BigInt(0)
) {
  const accountBook = summarizeOrders(orders.filter(isLedgerOrder));
  const wallet = summarizeWalletForLedger(transactions);
  const totalDebit = roundMoney(accountBook.booked + money(wallet.debitPaise) + money(invoiceAdjustmentPaise));
  const totalCredit = money(wallet.creditPaise);
  return { accountBook, totalDebit, totalCredit, netBalance: roundMoney(totalDebit - totalCredit) };
}

function summaryFrom(
  orders: LedgerOrder[],
  transactions: Array<{ type: WalletTransactionType; amountPaise: bigint; metadata: Prisma.JsonValue | null; orderId?: bigint | null }>,
  bills: Array<{ isStandalone: boolean; billAmountPaise: bigint; debitNotePaise: bigint; creditNotePaise: bigint }>
) {
  const invoiceDebitPaise = bills.reduce((sum, bill) => {
    const debit = bill.isStandalone ? bill.billAmountPaise : bill.debitNotePaise - bill.creditNotePaise;
    return sum + debit;
  }, BigInt(0));
  return calculateLedgerSummary(orders, transactions, invoiceDebitPaise);
}

async function canAccessDealer(client: LedgerClient, actor: AuthActor, dealerId: bigint) {
  if (isAdminLike(actor)) return true;
  if (actor.role === "ACCOUNTANT") return true;
  if (actor.role === "DEALER") return actor.dealerId === dealerId;
  if (isStaffLike(actor) && actor.staffId) {
    const assignment = await client.dealerStaffAssignment.findFirst({
      where: { dealerId, active: true, removedAt: null, staff: staffTeamWhere(actor, actor.staffId), dealer: { deletedAt: null, user: { status: "ACTIVE" } } },
      select: { id: true },
    });
    return Boolean(assignment);
  }
  return false;
}

function dealerWhereForActor(actor: AuthActor): Prisma.DealerProfileWhereInput {
  const active = { deletedAt: null, user: { status: "ACTIVE" as const } };
  if (isAdminLike(actor)) return active;
  if (actor.role === "ACCOUNTANT") return active;
  if (actor.role === "DEALER" && actor.dealerId) return { ...active, id: actor.dealerId };
  if (isStaffLike(actor) && actor.staffId) return { ...active, staffAssignments: { some: { active: true, removedAt: null, staff: staffTeamWhere(actor, actor.staffId) } } };
  return { id: BigInt(-1) };
}

async function findDealerOrder(client: Pick<LedgerClient, "order">, dealerId: bigint, lookup: string) {
  const normalized = String(lookup ?? "").trim();
  if (!normalized) return null;
  const numericId = /^\d+$/.test(normalized) ? BigInt(normalized) : null;
  return client.order.findFirst({
    where: {
      dealerId,
      OR: [
        ...(numericId ? [{ id: numericId }] : []),
        { legacyPhpId: normalized },
        { orderNumber: normalized },
      ],
    },
    select: { id: true, orderNumber: true, legacyPhpId: true, orderDate: true },
  });
}

function unpaidInvoiceBalance(bills: Array<{ billAmountPaise: bigint; paidAmountPaise: bigint }>) {
  const unpaidPaise = bills.reduce((sum, bill) => {
    const balance = bill.billAmountPaise - bill.paidAmountPaise;
    return balance > BigInt(0) ? sum + balance : sum;
  }, BigInt(0));
  return money(unpaidPaise);
}

export async function getCollectiveLedger(actor: AuthActor) {
  const dealers = await prisma.dealerProfile.findMany({
    where: dealerWhereForActor(actor),
    include: {
      user: { select: { email: true, status: true } },
      wallet: true,
      // Sales Managers (Staff with staffRoleType "1") actively assigned to the dealer.
      staffAssignments: {
        where: { active: true, staff: { staffRoleType: "1", user: { status: "ACTIVE", deletedAt: null } } },
        select: { staff: { select: { displayName: true } } },
        orderBy: { assignedAt: "desc" },
      },
    },
    orderBy: { businessName: "asc" },
  });
  const dealerIds = dealers.map((dealer) => dealer.id);
  const [orders, transactions, bills] = dealerIds.length === 0 ? [[], [], []] : await Promise.all([
    prisma.order.findMany({ where: { dealerId: { in: dealerIds } }, include: orderInclude }),
    prisma.walletTransaction.findMany({ where: { dealerId: { in: dealerIds } } }),
    prisma.ledgerBill.findMany({ where: { dealerId: { in: dealerIds } }, select: { dealerId: true, billAmountPaise: true, paidAmountPaise: true, debitNotePaise: true, creditNotePaise: true, isStandalone: true } }),
  ]);

  return dealers.map((dealer) => {
    const dealerOrders = orders.filter((order) => order.dealerId === dealer.id);
    const dealerTransactions = transactions.filter((tx) => tx.dealerId === dealer.id);
    const dealerBills = bills.filter((bill) => bill.dealerId === dealer.id);
    const summary = summaryFrom(dealerOrders, dealerTransactions, dealerBills);
    const assignedSm = dealer.staffAssignments.map((assignment) => assignment.staff.displayName).join(", ");
    return { ...normalizeDealer(dealer, dealer.wallet), assignedSm, totalDebit: summary.totalDebit, totalCredit: summary.totalCredit, netBalance: summary.netBalance, accountBook: summary.accountBook, pendingDues: unpaidInvoiceBalance(dealerBills) };
  });
}

export async function getDealerLedger(actor: AuthActor, rawDealerId: string) {
  const dealerId = parseBigIntId(rawDealerId, "dealer id");
  if (!(await canAccessDealer(prisma, actor, dealerId))) throw Object.assign(new Error("Ledger access denied."), { status: 403 });

  const dealer = await prisma.dealerProfile.findFirst({
    where: { id: dealerId, deletedAt: null, user: { status: "ACTIVE" } },
    include: { user: { select: { email: true, status: true } }, wallet: true },
  });
  if (!dealer) throw Object.assign(new Error("Dealer not found"), { status: 404 });

  const [orders, transactions, bills] = await Promise.all([
    prisma.order.findMany({ where: { dealerId }, include: orderInclude, orderBy: { orderDate: "desc" } }),
    prisma.walletTransaction.findMany({ where: { dealerId }, include: { order: true }, orderBy: { createdAt: "desc" } }),
    prisma.ledgerBill.findMany({ where: { dealerId }, include: { temporaryBill: { select: { items: { orderBy: { variantId: "asc" } } } } }, orderBy: [{ billDate: "desc" }, { id: "desc" }] }),
  ]);
  const summary = summaryFrom(orders, transactions, bills);
  const numbers = orderNumbersOf(orders);
  return {
    dealer: normalizeDealer(dealer, dealer.wallet),
    summary: { totalDebit: summary.totalDebit, totalCredit: summary.totalCredit, netBalance: summary.netBalance },
    summaryStats: summarizeOrders(orders),
    pendingDues: unpaidInvoiceBalance(bills),
    orders: orders.filter(isLedgerOrder).map(mapPostgresOrderToLegacy),
    bills: bills.map((bill) => normalizeLedgerBill(bill, numbers)),
    transactionCount: transactions.length,
  };
}

export async function getDealerLedgerTransactions(actor: AuthActor, rawDealerId: string, options: { page?: number; limit?: number }) {
  const dealerId = parseBigIntId(rawDealerId, "dealer id");
  if (!(await canAccessDealer(prisma, actor, dealerId))) throw Object.assign(new Error("Ledger access denied."), { status: 403 });
  const pageSize = Math.min(100, Math.max(5, Number(options.limit || 20)));
  const requestedPage = Math.max(1, Number(options.page || 1));
  const [walletTransactions, numbers] = await Promise.all([
    prisma.walletTransaction.findMany({ where: { dealerId }, include: { order: true }, orderBy: { createdAt: "desc" } }),
    dealerOrderNumbers(prisma, dealerId),
  ]);
  const allTransactions = walletTransactions.map((tx) => walletLedgerTransaction(tx, numbers, actor.role === "DEALER"));
  const count = allTransactions.length;
  const totalPages = Math.max(1, Math.ceil(count / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const start = (page - 1) * pageSize;
  return { data: allTransactions.slice(start, start + pageSize), count, page, pageSize, totalPages, hasNextPage: page < totalPages, hasPreviousPage: page > 1 };
}

export async function getLedgerBillPdf(actor: AuthActor, rawDealerId: string, rawBillId: string, index: number) {
  const dealerId = parseBigIntId(rawDealerId, "dealer id");
  if (!(await canAccessDealer(prisma, actor, dealerId))) throw Object.assign(new Error("Ledger access denied."), { status: 403 });

  const billId = parseBigIntId(rawBillId, "bill id");
  const bill = await prisma.ledgerBill.findFirst({ where: { id: billId, dealerId } });
  if (!bill) throw Object.assign(new Error("Ledger bill not found."), { status: 404 });

  const file = ledgerBillPdfs(bill)[index];
  if (!file) throw Object.assign(new Error("Bill PDF not found."), { status: 404 });
  return file;
}

// Shared by create and edit so a bill is held to the same rules both ways.
function parseBillFields(body: Record<string, unknown>, allowZero = false) {
  const billAmount = Number(body.billAmount);
  if (String(body.billAmount ?? "").trim() === "" || !Number.isFinite(billAmount) || billAmount < 0 || (!allowZero && billAmount === 0)) {
    throw Object.assign(new Error("Valid bill amount is required."), { status: 400 });
  }

  const gstPercent = Number(body.gstPercent ?? 0);
  if (!Number.isFinite(gstPercent) || gstPercent < 0) throw Object.assign(new Error("Valid GST percent is required."), { status: 400 });

  return {
    billAmountPaise: toPaise(billAmount),
    gstPercent,
    billDate: parseDateOnly(body.billDate, "bill date"),
    billNumber: String(body.billNumber ?? "").trim().slice(0, 60) || null,
  };
}

// The download route fetches a stored PDF URL server-side, so only raw files in
// this app's own Cloudinary account (what the bill-pdf route returns) are kept.
function assertOwnBillUploads(files: LedgerBillPdf[]) {
  const prefix = `/${process.env.CLOUDINARY_CLOUD_NAME}/raw/upload/`;
  const own = (file: LedgerBillPdf) => {
    try {
      const url = new URL(file.url);
      return Boolean(process.env.CLOUDINARY_CLOUD_NAME) && url.protocol === "https:" && url.hostname === "res.cloudinary.com" && url.pathname.startsWith(prefix);
    } catch {
      return false;
    }
  };
  if (!files.every(own)) throw Object.assign(new Error("Bill PDFs must be uploaded through the bill form."), { status: 400 });
}

export async function recordLedgerBill(actor: AuthActor, rawDealerId: string, body: Record<string, unknown>) {
  const dealerId = parseBigIntId(rawDealerId, "dealer id");
  if (actor.role !== "ACCOUNTANT") throw Object.assign(new Error("Only Accountant can save ledger bills."), { status: 403 });

  const withoutDispatch = body.withoutDispatch === true;
  const isStandalone = body.standalone === true;
  const requestedOrderNumbers = Array.isArray(body.orderNumbers)
    ? body.orderNumbers.map((value) => String(value || "").trim()).filter(Boolean)
    : [String(body.orderNumber || body.orderId || "").trim()].filter(Boolean);
  const uniqueRequestedOrderNumbers = Array.from(new Set(requestedOrderNumbers));
  if (isStandalone && (
    withoutDispatch || body.orderNumber || body.orderId ||
    (body.orderNumbers != null && (!Array.isArray(body.orderNumbers) || body.orderNumbers.length > 0)) ||
    (body.shipmentIds != null && (!Array.isArray(body.shipmentIds) || body.shipmentIds.length > 0))
  )) {
    throw Object.assign(new Error("Standalone invoices cannot include orders or shipments."), { status: 400 });
  }
  if (withoutDispatch && requestedOrderNumbers.length !== 1) {
    throw Object.assign(new Error("Select one order for a bill without dispatch."), { status: 400 });
  }
  if (withoutDispatch && Array.isArray(body.shipmentIds) && body.shipmentIds.length > 0) {
    throw Object.assign(new Error("A bill without dispatch cannot include shipments."), { status: 400 });
  }
  if (!isStandalone && uniqueRequestedOrderNumbers.length === 0) throw Object.assign(new Error("At least one order number is required."), { status: 400 });

  const { billAmountPaise, gstPercent, billDate, billNumber } = parseBillFields(body);
  if (isStandalone && !billNumber) throw Object.assign(new Error("Invoice number is required for a standalone invoice."), { status: 400 });
  const uploadedPdfs = parseLedgerBillPdfs(body.pdfFiles);
  assertOwnBillUploads(uploadedPdfs);
  const pdfNames = uploadedPdfs.length > 0
    ? uploadedPdfs.map((file) => file.name)
    : Array.isArray(body.pdfNames)
      ? body.pdfNames.map((value) => String(value || "").trim()).filter(Boolean)
      : [String(body.pdfName || "").trim()].filter(Boolean);
  const pdfName = pdfNames.join(", ").slice(0, 255) || null;
  const pdfUrl = uploadedPdfs[0]?.url.slice(0, 4000) || null;

  // Shipments this bill invoices (Dispatch Tracking's "Bill shipment").
  const shipmentIds = Array.from(new Set(
    (Array.isArray(body.shipmentIds) ? body.shipmentIds : []).map((value) => String(value ?? "").trim()).filter((value) => /^\d{1,18}$/.test(value))
  )).map((value) => BigInt(value));
  if (shipmentIds.length > 20) throw Object.assign(new Error("A bill can cover at most 20 shipments."), { status: 400 });

  try {
    return await prisma.$transaction(async (tx) => {
      const dealer = await tx.dealerProfile.findFirst({ where: { id: dealerId, deletedAt: null, user: { status: "ACTIVE" } }, select: { id: true } });
      if (!dealer) throw Object.assign(new Error("Dealer not found"), { status: 404 });

      const orderLookups = await Promise.all(uniqueRequestedOrderNumbers.map((orderNumber) => withoutDispatch
        ? tx.order.findFirst({
          where: { dealerId, orderNumber },
          select: { id: true, orderNumber: true, legacyPhpId: true, orderDate: true },
        })
        : findDealerOrder(tx, dealerId, orderNumber)));
      if (withoutDispatch && !orderLookups[0]) {
        throw Object.assign(new Error("Order not found for this dealer."), { status: 404 });
      }
      const storedOrderNumbers = uniqueRequestedOrderNumbers.map((orderNumber, index) => orderLookups[index]?.legacyPhpId || orderNumber);
      const linkedOrder = orderLookups.length === 1 ? orderLookups[0] : null;

      // Always a new bill: each dispatch of an order gets its own invoice and
      // credit-days clock, so an earlier invoice is never overwritten.
      const saved = await createLedgerInvoice(tx, actor, {
          dealerId,
          orderId: linkedOrder?.id ?? null,
          orderNumber: storedOrderNumbers.join(", "),
          isStandalone,
          billNumber,
          billAmountPaise,
          gstPercent,
          billDate,
          pdfName,
          pdfUrl,
          ...(uploadedPdfs.length > 0 ? { pdfFiles: uploadedPdfs as Prisma.InputJsonValue } : {}),
      });

      if (shipmentIds.length > 0) {
        // Only unbilled shipments of the orders on this bill; anything else rolls the bill back.
        const linked = await tx.orderShipment.updateMany({
          where: { id: { in: shipmentIds }, ledgerBillId: null, orderId: { in: orderLookups.flatMap((order) => (order ? [order.id] : [])) } },
          data: { ledgerBillId: saved.id },
        });
        if (linked.count !== shipmentIds.length) {
          throw Object.assign(new Error("A shipment is already billed or isn't on these orders."), { status: 409 });
        }
        await createAuditLog({
          tx, actor, action: AUDIT_ACTION.UPDATE, entity: AUDIT_ENTITY.INVOICE, entityId: saved.id,
          newValues: { ledgerBillId: saved.id.toString() },
          metadata: { change: "shipment_billed", shipmentIds: shipmentIds.map(String), orderNumber: saved.orderNumber },
        });
      }

      return { created: true, bill: normalizeLedgerBill(saved, orderNumbersOf(orderLookups.flatMap((order) => (order ? [order] : [])))) };
    });
  } catch (error) {
    throw duplicateBillNumber(error);
  }
}

export async function createLedgerInvoice(
  tx: Prisma.TransactionClient,
  actor: AuthActor,
  data: Prisma.LedgerBillUncheckedCreateInput,
  temporaryBillId?: bigint,
) {
  const bill = await tx.ledgerBill.create({ data });
  if (bill.isStandalone) {
    await createAuditLog({
      tx, actor, action: AUDIT_ACTION.CREATE, entity: AUDIT_ENTITY.INVOICE, entityId: bill.id,
      newValues: { dealerId: bill.dealerId.toString(), billNumber: bill.billNumber, billAmount: money(bill.billAmountPaise) },
      metadata: {
        change: "standalone_bill_created",
        ...(temporaryBillId && { temporaryBillId: temporaryBillId.toString() }),
      },
    });
  }
  return bill;
}

export function duplicateBillNumber(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002"
    ? Object.assign(new Error("Bill number already used for this dealer."), { status: 409 })
    : error;
}

/**
 * The accountant's correction of a saved bill: amount, date, number, GST, PDFs.
 * A bill is a record, not money, so no wallet entry is written; the audit row
 * keeps the old and new values with the reason. The orders on the bill and what
 * has been paid against it are not editable here.
 */
export async function updateLedgerBill(actor: AuthActor, rawDealerId: string, body: Record<string, unknown>) {
  const dealerId = parseBigIntId(rawDealerId, "dealer id");
  if (actor.role !== "ACCOUNTANT") throw Object.assign(new Error("Only Accountant can edit ledger bills."), { status: 403 });
  const billId = parseBigIntId(body.billId, "bill id");
  const reason = String(body.reason ?? "").trim().slice(0, 500);
  if (!reason) throw Object.assign(new Error("Enter the reason for the change."), { status: 400 });

  const next = parseBillFields(body, true);
  const newPdfs = parseLedgerBillPdfs(body.newPdfFiles);
  assertOwnBillUploads(newPdfs);
  const keepUrls = new Set((Array.isArray(body.keepPdfUrls) ? body.keepPdfUrls : []).map(String));

  try {
    return await prisma.$transaction(async (tx) => {
      const bill = await tx.ledgerBill.findFirst({ where: { id: billId, dealerId } });
      if (!bill) throw Object.assign(new Error("Ledger bill not found."), { status: 404 });

      if (bill.isStandalone && !next.billNumber) {
        throw Object.assign(new Error("Invoice number is required for a standalone invoice."), { status: 400 });
      }

      if (next.billAmountPaise === BigInt(0) && bill.creditNotePaise === BigInt(0)) {
        throw Object.assign(new Error("Valid bill amount is required."), { status: 400 });
      }
      if (bill.creditNotePaise > BigInt(0) && next.billAmountPaise < bill.debitNotePaise) {
        throw Object.assign(new Error("The credit note would exceed the original invoice amount."), { status: 422 });
      }
      if (next.billAmountPaise < bill.paidAmountPaise) {
        throw Object.assign(new Error(`Rs ${money(bill.paidAmountPaise)} is already paid against this bill; the amount can't be lower.`), { status: 422 });
      }

      // Kept files come from the stored record, never the request.
      const oldPdfs = ledgerBillPdfs(bill);
      const pdfs = [...oldPdfs.filter((file) => keepUrls.has(file.url)), ...newPdfs];
      const pdfsChanged = newPdfs.length > 0 || pdfs.length !== oldPdfs.length;

      const before = {
        billAmount: money(bill.billAmountPaise),
        gstPercent: Number(bill.gstPercent),
        billDate: normalizeDateOnly(bill.billDate),
        billNumber: bill.billNumber,
        pdfs: oldPdfs.map((file) => file.name),
      };
      const after = {
        billAmount: money(next.billAmountPaise),
        gstPercent: next.gstPercent,
        billDate: normalizeDateOnly(next.billDate),
        billNumber: next.billNumber,
        pdfs: pdfs.map((file) => file.name),
      };
      const changed = (Object.keys(before) as Array<keyof typeof before>).filter((key) => (key === "pdfs" ? pdfsChanged : before[key] !== after[key]));
      const numbers = await dealerOrderNumbers(tx, dealerId);
      if (changed.length === 0) return { changed: false, bill: normalizeLedgerBill(bill, numbers) };

      const updated = await tx.ledgerBill.updateMany({
        where: {
          id: bill.id, billAmountPaise: bill.billAmountPaise, creditNotePaise: bill.creditNotePaise, debitNotePaise: bill.debitNotePaise,
          paidAmountPaise: { lte: next.billAmountPaise },
        },
        data: {
          billAmountPaise: next.billAmountPaise,
          gstPercent: next.gstPercent,
          billDate: next.billDate,
          billNumber: next.billNumber,
          ...(pdfsChanged ? {
            pdfFiles: pdfs.length > 0 ? (pdfs as Prisma.InputJsonValue) : Prisma.DbNull,
            pdfName: pdfs.map((file) => file.name).join(", ").slice(0, 255) || null,
            pdfUrl: pdfs[0]?.url.slice(0, 4000) || null,
          } : {}),
        },
      });
      if (updated.count === 0) {
        throw Object.assign(new Error("The bill changed while saving. Reload and try again."), { status: 409 });
      }

      const pick = (values: Record<string, unknown>) => Object.fromEntries(changed.map((key) => [key, values[key]]));
      await createAuditLog({
        tx, actor, action: AUDIT_ACTION.UPDATE, entity: AUDIT_ENTITY.INVOICE, entityId: bill.id,
        oldValues: pick(before),
        newValues: pick(after),
        metadata: { change: "bill_edited", orderNumber: bill.orderNumber, reason },
      });

      return { changed: true, bill: normalizeLedgerBill(await tx.ledgerBill.findUniqueOrThrow({ where: { id: bill.id } }), numbers) };
    });
  } catch (error) {
    throw duplicateBillNumber(error);
  }
}

export function setLedgerBillDebitNote(actor: AuthActor, dealerId: string, body: Record<string, unknown>) {
  return setLedgerBillNote(actor, dealerId, body, "debitNote");
}

export function setLedgerBillCreditNote(actor: AuthActor, dealerId: string, body: Record<string, unknown>) {
  return setLedgerBillNote(actor, dealerId, body, "creditNote");
}

async function setLedgerBillNote(actor: AuthActor, rawDealerId: string, body: Record<string, unknown>, field: "creditNote" | "debitNote") {
  const dealerId = parseBigIntId(rawDealerId, "dealer id");
  const isCredit = field === "creditNote";
  const label = isCredit ? "credit note" : "debit note";
  if (actor.role !== "ACCOUNTANT") throw Object.assign(new Error(`Only Accountant can add a ${label}.`), { status: 403 });
  const billId = parseBigIntId(body.billId, "bill id");
  const rawAmount = body[field];
  const amount = Number(rawAmount);
  if ((typeof rawAmount !== "number" && typeof rawAmount !== "string") || String(rawAmount).trim() === "" || !Number.isSafeInteger(Math.round(amount * 100)) || amount < 0) {
    throw Object.assign(new Error(`Enter a valid ${label} amount.`), { status: 400 });
  }
  const notePaise = toPaise(amount);
  if (amount > 0 && notePaise === BigInt(0)) {
    throw Object.assign(new Error(`Enter at least Rs 0.01 for the ${label}.`), { status: 400 });
  }
  const reason = String(body.reason ?? "").trim().slice(0, 500);
  if (notePaise > BigInt(0) && !reason) throw Object.assign(new Error(`Enter the reason for the ${label}.`), { status: 400 });

  return prisma.$transaction(async (tx) => {
    const bill = await tx.ledgerBill.findFirst({ where: { id: billId, dealerId } });
    if (!bill) throw Object.assign(new Error("Ledger bill not found."), { status: 404 });
    const previousNote = isCredit ? bill.creditNotePaise : bill.debitNotePaise;
    const previousReason = isCredit ? bill.creditNoteReason : bill.debitNoteReason;
    const nextReason = notePaise > BigInt(0) ? reason : null;
    const numbers = await dealerOrderNumbers(tx, dealerId);
    if (notePaise === previousNote && nextReason === previousReason) return { changed: false, bill: normalizeLedgerBill(bill, numbers) };

    const original = bill.billAmountPaise - bill.debitNotePaise + bill.creditNotePaise;
    if (isCredit && notePaise > BigInt(0) && notePaise > original) {
      throw Object.assign(new Error("The credit note can't exceed the original invoice amount."), { status: 422 });
    }
    const delta = notePaise - previousNote;
    const nextAmountPaise = bill.billAmountPaise + (isCredit ? -delta : delta);
    if (nextAmountPaise < bill.paidAmountPaise) {
      throw Object.assign(new Error(`Rs ${money(bill.paidAmountPaise)} is already paid against this bill; the ${label} can't bring it lower.`), { status: 422 });
    }
    const updated = await tx.ledgerBill.updateMany({
      where: {
        id: bill.id, billAmountPaise: bill.billAmountPaise, creditNotePaise: bill.creditNotePaise, debitNotePaise: bill.debitNotePaise,
        creditNoteReason: bill.creditNoteReason, debitNoteReason: bill.debitNoteReason, paidAmountPaise: { lte: nextAmountPaise },
      },
      data: {
        billAmountPaise: nextAmountPaise,
        ...(isCredit ? { creditNotePaise: notePaise, creditNoteReason: nextReason } : { debitNotePaise: notePaise, debitNoteReason: nextReason }),
      },
    });
    if (updated.count === 0) {
      throw Object.assign(new Error("The bill changed while saving. Reload and try again."), { status: 409 });
    }
    await createAuditLog({
      tx, actor, action: AUDIT_ACTION.UPDATE, entity: AUDIT_ENTITY.INVOICE, entityId: bill.id,
      oldValues: { [field]: money(previousNote), billAmount: money(bill.billAmountPaise), reason: previousReason },
      newValues: { [field]: money(notePaise), billAmount: money(nextAmountPaise), reason: nextReason },
      metadata: { change: isCredit ? "credit_note" : "debit_note", orderNumber: bill.orderNumber },
    });
    return { changed: true, bill: normalizeLedgerBill(await tx.ledgerBill.findUniqueOrThrow({ where: { id: bill.id } }), numbers) };
  });
}

function parseBillIds(value: unknown) {
  const ids = (Array.isArray(value) ? value : []).map((id) => parseBigIntId(id, "bill id"));
  if (ids.length === 0) throw Object.assign(new Error("Select the bills."), { status: 400 });
  return ids;
}

/**
 * Temporary credit relief for a credit-terms dealer.
 *   days        - adds N days to the selected bills still unpaid, so the extension
 *                 lapses on its own: other and later bills keep the base terms.
 *   remove_days - takes the extension off the selected bills.
 *   limit - tops up the temporary pot; orders draw it down once the base limit
 *           is spent, and at zero the dealer is back on the base limit.
 */
export async function extendDealerCredit(actor: AuthActor, rawDealerId: string, body: Record<string, unknown>) {
  const dealerId = parseBigIntId(rawDealerId, "dealer id");
  if (actor.role !== "ADMIN" && actor.role !== "ACCOUNTANT") throw Object.assign(new Error("Only Admin or Accountant can extend credit."), { status: 403 });

  const type = String(body.type ?? "");
  const note = String(body.note ?? "").trim().slice(0, 500) || null;

  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT id FROM dealer_profiles WHERE id = ${dealerId} FOR UPDATE`;
    const dealer = await tx.dealerProfile.findFirst({
      where: { id: dealerId, deletedAt: null },
      select: { id: true, creditDays: true, creditLimitPaise: true, tempCreditLimitPaise: true, wallet: { select: { status: true } } },
    });
    if (!dealer) throw Object.assign(new Error("Dealer not found"), { status: 404 });
    if (dealer.creditDays === null || dealerTerms(dealer, dealer.wallet) !== "credit") throw Object.assign(new Error("This dealer is not on credit terms."), { status: 400 });

    if (type === "days") {
      const days = Number(body.days);
      if (!Number.isInteger(days) || days <= 0 || days > 365) throw Object.assign(new Error("Enter a whole number of days between 1 and 365."), { status: 400 });
      const bills = await tx.ledgerBill.findMany({ where: { dealerId, id: { in: parseBillIds(body.billIds) } }, select: { id: true, orderNumber: true, billAmountPaise: true, paidAmountPaise: true } });
      const unpaid = bills.filter((bill) => bill.billAmountPaise > bill.paidAmountPaise);
      if (unpaid.length === 0) throw Object.assign(new Error("None of the selected bills is unpaid."), { status: 400 });
      await tx.ledgerBill.updateMany({ where: { id: { in: unpaid.map((bill) => bill.id) } }, data: { extraCreditDays: { increment: days } } });
      await createAuditLog({
        tx, actor, action: AUDIT_ACTION.UPDATE, entity: AUDIT_ENTITY.DEALER, entityId: dealerId,
        newValues: { extraCreditDays: days },
        metadata: { change: "temporary_credit_days", bills: unpaid.map((bill) => bill.orderNumber), note },
      });
      return { type, days, billCount: unpaid.length };
    }

    if (type === "remove_days") {
      const bills = await tx.ledgerBill.findMany({
        where: { dealerId, id: { in: parseBillIds(body.billIds) }, extraCreditDays: { gt: 0 } },
        select: { id: true, orderNumber: true, extraCreditDays: true },
      });
      if (bills.length === 0) throw Object.assign(new Error("No extension to remove on the selected bills."), { status: 400 });
      await tx.ledgerBill.updateMany({ where: { id: { in: bills.map((bill) => bill.id) } }, data: { extraCreditDays: 0 } });
      await createAuditLog({
        tx, actor, action: AUDIT_ACTION.UPDATE, entity: AUDIT_ENTITY.DEALER, entityId: dealerId,
        oldValues: { extraCreditDays: Object.fromEntries(bills.map((bill) => [bill.id.toString(), bill.extraCreditDays])) },
        newValues: { extraCreditDays: 0 },
        metadata: { change: "temporary_credit_days_removed", bills: bills.map((bill) => bill.orderNumber), note },
      });
      return { type, billCount: bills.length };
    }

    if (type === "limit") {
      if (dealer.creditLimitPaise === null) throw Object.assign(new Error("This dealer has no credit limit to extend."), { status: 400 });
      const amount = Number(body.amount);
      if (!Number.isFinite(amount) || amount <= 0) throw Object.assign(new Error("Enter a valid amount."), { status: 400 });
      const amountPaise = toPaise(amount);
      const updated = await tx.dealerProfile.update({
        where: { id: dealerId },
        data: { tempCreditLimitPaise: { increment: amountPaise } },
        select: { tempCreditLimitPaise: true },
      });
      await createAuditLog({
        tx, actor, action: AUDIT_ACTION.UPDATE, entity: AUDIT_ENTITY.DEALER, entityId: dealerId,
        oldValues: { tempCreditLimit: money(dealer.tempCreditLimitPaise) },
        newValues: { tempCreditLimit: money(updated.tempCreditLimitPaise) },
        metadata: { change: "temporary_credit_limit", added: amount, note },
      });
      return { type, amount, tempCreditLimit: money(updated.tempCreditLimitPaise) };
    }

    throw Object.assign(new Error("Unknown extension type."), { status: 400 });
  });
}

export async function recordLedgerPayment(actor: AuthActor, rawDealerId: string, body: Record<string, unknown>, idempotencyHeader?: string | null) {
  const dealerId = parseBigIntId(rawDealerId, "dealer id");
  if (actor.role !== "ACCOUNTANT") throw Object.assign(new Error("Only Accountant can record ledger payments."), { status: 403 });
  const idempotencyKey = String(idempotencyHeader || body.idempotencyKey || "").trim().slice(0, 240);
  if (!idempotencyKey) throw Object.assign(new Error("Idempotency key is required."), { status: 400 });
  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw Object.assign(new Error("Valid amount is required"), { status: 400 });

  const rawBillId = String(body.billId || "").trim();
  const billId = rawBillId ? parseBigIntId(rawBillId, "bill id") : null;
  const paymentDate = body.paymentDate ? parseDateOnly(body.paymentDate, "payment date") : null;
  const creditNote = body.paymentMode === "Credit Note";
  if (creditNote && !String(body.narration || "").trim()) throw Object.assign(new Error("Credit note reason is required."), { status: 400 });

  return prisma.$transaction(async (tx) => {
    const dealer = await tx.dealerProfile.findFirst({ where: { id: dealerId, deletedAt: null, user: { status: "ACTIVE" } }, select: { id: true, creditDays: true, wallet: { select: { status: true } } } });
    if (!dealer) throw Object.assign(new Error("Dealer not found"), { status: 404 });

    const bill = billId
      ? await tx.ledgerBill.findFirst({ where: { id: billId, dealerId } })
      : null;
    if (billId && !bill) throw Object.assign(new Error("Ledger bill not found."), { status: 404 });

    const invoiceNumber = bill?.isStandalone ? bill.billNumber : null;
    const result = await applyWalletChange(tx, dealerId, WalletTransactionType.CREDIT, amount, {
      idempotencyKey,
      reference: String(body.referenceId || body.reference || invoiceNumber || bill?.orderNumber || "").trim().slice(0, 200),
      note: String(body.narration || `Payment received - ${body.paymentMode || "Cash"}`).trim().slice(0, 1000),
      metadata: {
        ledgerPayment: true,
        billId: bill?.id.toString() || null,
        orderNumber: invoiceNumber ? null : bill?.orderNumber || String(body.referenceId || body.reference || "").trim() || null,
        paymentMode: String(body.paymentMode || "Cash"),
        paymentDate: body.paymentDate || null,
        creditNote,
      },
      actor: { userId: actor.userId, role: actor.role, displayName: actor.displayName },
      allowCreate: true,
      // Only an advance dealer's unbilled payment tops up the wallet. Credit
      // dealers pay down bills: bill.paidAmountPaise below is what frees their
      // limit (see dealerCreditLimit.ts). And a payment against a bill only
      // settles that bill, even for an advance dealer clearing an old credit bill.
      recordOnly: dealerTerms(dealer, dealer.wallet) !== "advance" || bill !== null,
    });

    const numbers = bill ? await dealerOrderNumbers(tx, dealerId) : new Map<string, string>();
    if (result.duplicate) {
      return { ...result, bill: bill ? normalizeLedgerBill(bill, numbers) : null };
    }

    if (!bill) return { ...result, bill: null };
    const nextPaid = bill.paidAmountPaise + toPaise(amount);
    const updated = await tx.ledgerBill.updateMany({
      where: { id: bill.id, billAmountPaise: bill.billAmountPaise, paidAmountPaise: bill.paidAmountPaise },
      data: {
        paidAmountPaise: nextPaid > bill.billAmountPaise ? bill.billAmountPaise : nextPaid,
        lastPaymentDate: paymentDate ?? bill.lastPaymentDate ?? new Date(),
      },
    });
    if (updated.count === 0) {
      throw Object.assign(new Error("The bill changed while recording the payment. Reload and try again."), { status: 409 });
    }
    const savedBill = await tx.ledgerBill.findUniqueOrThrow({ where: { id: bill.id }, include: { temporaryBill: { select: { items: { orderBy: { variantId: "asc" } } } } } });
    return { ...result, bill: normalizeLedgerBill(savedBill, numbers) };
  });
}

/* ── Payment corrections: the accountant asks, an Admin approves ──────────────
   A wrongly entered payment is recorded in
   two rows: the CREDIT wallet transaction and the bill's paidAmountPaise. Approval
   rewrites both together; nothing changes while the request is pending. */

function ledgerPaymentsOnBill(billId: bigint): Prisma.WalletTransactionWhereInput {
  return {
    type: WalletTransactionType.CREDIT,
    AND: [{ metadata: { path: ["ledgerPayment"], equals: true } }, { metadata: { path: ["billId"], equals: billId.toString() } }],
  };
}

function jsonObject(value: Prisma.JsonValue | null) {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function metaDate(value: unknown) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

/* An advance dealer's money in: it moved the wallet, so it is corrected by a new
   adjustment entry, never by rewriting the row (later balances depend on it). */
function isWalletPayment(tx: { balanceBeforePaise: bigint; balanceAfterPaise: bigint; metadata: Prisma.JsonValue | null }) {
  return tx.balanceBeforePaise !== tx.balanceAfterPaise && !isSettlementTransaction(tx.metadata);
}

/** What the payment counts for now: a corrected wallet payment keeps its original row amount. */
function currentAmountPaise(tx: { amountPaise: bigint; metadata: Prisma.JsonValue | null }) {
  const corrected = jsonObject(tx.metadata).correctedAmountPaise;
  return typeof corrected === "string" ? BigInt(corrected) : tx.amountPaise;
}

/** The payments on one bill, or the dealer's wallet payments without a bill id; newest first, each with its latest correction request. */
export async function getBillPayments(actor: AuthActor, rawDealerId: string, rawBillId: string) {
  const dealerId = parseBigIntId(rawDealerId, "dealer id");
  const billId = rawBillId ? parseBigIntId(rawBillId, "bill id") : null;
  if (actor.role !== "ACCOUNTANT" && !isAdminLike(actor)) throw Object.assign(new Error("Ledger access denied."), { status: 403 });
  const payments = await prisma.walletTransaction.findMany({
    where: { dealerId, ...(billId ? ledgerPaymentsOnBill(billId) : { type: WalletTransactionType.CREDIT }) },
    include: { paymentCorrections: { orderBy: { createdAt: "desc" }, take: 1 } },
    orderBy: { createdAt: "desc" },
  });
  return payments.filter((payment) => billId || isWalletPayment(payment)).map((payment) => {
    const meta = jsonObject(payment.metadata);
    const latest = payment.paymentCorrections[0];
    return {
      id: payment.id.toString(),
      amount: money(currentAmountPaise(payment)),
      paymentDate: metaDate(meta.paymentDate) ?? normalizeDateOnly(payment.createdAt) ?? "",
      mode: typeof meta.paymentMode === "string" ? meta.paymentMode : "",
      reference: payment.reference ?? "",
      recordedBy: typeof meta.actorName === "string" ? meta.actorName : "",
      correction: latest
        ? { status: latest.status, amount: money(latest.newAmountPaise), reviewedBy: latest.reviewedByName ?? "", reviewNote: latest.reviewNote ?? "" }
        : null,
    };
  });
}

/** The accountant's fix to a payment recorded against a bill. Applied only when an Admin approves it. */
export async function requestPaymentCorrection(actor: AuthActor, rawDealerId: string, body: Record<string, unknown>) {
  const dealerId = parseBigIntId(rawDealerId, "dealer id");
  if (actor.role !== "ACCOUNTANT") throw Object.assign(new Error("Only Accountant can correct payments."), { status: 403 });
  const paymentId = parseBigIntId(body.paymentId, "payment id");
  const amount = Number(body.amount);
  if (!Number.isFinite(amount) || amount < 0) throw Object.assign(new Error("Enter the correct amount."), { status: 400 });
  const newAmountPaise = toPaise(amount);
  const newPaymentDate = parseDateOnly(body.paymentDate, "payment date");
  const enteredMode = String(body.paymentMode ?? "").trim().slice(0, 40);
  const enteredReference = String(body.reference ?? "").trim().slice(0, 200) || null;
  const reason = String(body.reason ?? "").trim().slice(0, 500);
  if (!reason) throw Object.assign(new Error("Enter the reason for the correction."), { status: 400 });

  return prisma.$transaction(async (tx) => {
    // Serialize requests for the same payment so only one can enter the pending queue.
    await tx.$executeRaw`SELECT id FROM wallet_transactions WHERE id = ${paymentId} AND dealer_id = ${dealerId} FOR UPDATE`;
    const payment = await tx.walletTransaction.findFirst({ where: { id: paymentId, dealerId, type: WalletTransactionType.CREDIT } });
    const meta = jsonObject(payment?.metadata ?? null);
    const billId = String(meta.billId ?? "");
    const onWallet = payment !== null && isWalletPayment(payment);
    if (!payment || (!onWallet && (meta.ledgerPayment !== true || !/^\d+$/.test(billId)))) {
      throw Object.assign(new Error("This entry is not a payment that can be corrected."), { status: 404 });
    }
    if (onWallet) {
      const wallet = await tx.dealerWallet.findUnique({ where: { dealerId }, select: { status: true } });
      if (wallet?.status !== "ACTIVE") throw Object.assign(new Error("This dealer is no longer on advance terms."), { status: 422 });
    } else if (!enteredMode || newAmountPaise === BigInt(0)) {
      throw Object.assign(new Error("Enter the correct amount and payment mode."), { status: 400 });
    }
    if (await tx.paymentCorrectionRequest.count({ where: { walletTransactionId: payment.id, status: "PENDING" } })) {
      throw Object.assign(new Error("This payment already has a correction waiting for Admin approval."), { status: 409 });
    }

    const oldAmountPaise = currentAmountPaise(payment);
    const oldDate = metaDate(meta.paymentDate) ?? (onWallet ? normalizeDateOnly(payment.createdAt) ?? null : null);
    const oldMode = typeof meta.paymentMode === "string" ? meta.paymentMode : null;
    // Wallet corrections change the amount and date only.
    const newMode = onWallet ? oldMode ?? "" : enteredMode;
    const newReference = onWallet ? payment.reference : enteredReference;
    const unchanged = oldAmountPaise === newAmountPaise
      && oldDate === normalizeDateOnly(newPaymentDate)
      && (oldMode ?? "") === newMode
      && (payment.reference || null) === newReference;
    if (unchanged) throw Object.assign(new Error("Nothing to correct: these details match the recorded payment."), { status: 400 });

    const request = await tx.paymentCorrectionRequest.create({
      data: {
        dealerId,
        billId: onWallet ? null : BigInt(billId),
        walletTransactionId: payment.id,
        oldAmountPaise,
        newAmountPaise,
        oldPaymentDate: oldDate ? new Date(`${oldDate}T00:00:00.000Z`) : null,
        newPaymentDate,
        oldMode,
        newMode,
        oldReference: payment.reference,
        newReference,
        reason,
        requestedByUserId: actor.userId,
        requestedByName: actor.displayName,
      },
    });
    await createAuditLog({
      tx, actor, action: AUDIT_ACTION.CREATE, entity: AUDIT_ENTITY.PAYMENT, entityId: payment.id,
      oldValues: { amount: money(oldAmountPaise), paymentDate: oldDate, mode: oldMode, reference: payment.reference },
      newValues: { amount: money(newAmountPaise), paymentDate: normalizeDateOnly(newPaymentDate), mode: newMode, reference: newReference },
      metadata: { change: "payment_correction_requested", requestId: request.id.toString(), billId, reason },
    });
    return { requestId: request.id.toString() };
  });
}

/** Admin's queue: pending requests oldest first, or the reviewed history newest first. */
export async function listPaymentCorrections(actor: AuthActor, view: string) {
  if (actor.role !== "ADMIN") throw Object.assign(new Error("Only Admin can review payment corrections."), { status: 403 });
  const history = view === "history";
  const rows = await prisma.paymentCorrectionRequest.findMany({
    where: history ? { status: { not: "PENDING" } } : { status: "PENDING" },
    include: { dealer: { select: { businessName: true, wallet: { select: { balancePaise: true } } } }, bill: true },
    orderBy: { createdAt: history ? "desc" : "asc" },
    take: 200,
  });
  return rows.map((row) => ({
    id: row.id.toString(),
    status: row.status,
    dealerId: row.dealerId.toString(),
    dealerName: row.dealer.businessName,
    walletBalance: money(row.dealer.wallet?.balancePaise),
    bill: row.bill && {
      billNumber: row.bill.billNumber ?? "",
      orderLabel: formatDisplayOrderNumber(row.bill.orderNumber),
      billDate: normalizeDateOnly(row.bill.billDate) ?? "",
      billAmount: money(row.bill.billAmountPaise),
      paidAmount: money(row.bill.paidAmountPaise),
    },
    old: { amount: money(row.oldAmountPaise), paymentDate: normalizeDateOnly(row.oldPaymentDate) ?? "", mode: row.oldMode ?? "", reference: row.oldReference ?? "" },
    next: { amount: money(row.newAmountPaise), paymentDate: normalizeDateOnly(row.newPaymentDate) ?? "", mode: row.newMode, reference: row.newReference ?? "" },
    reason: row.reason,
    requestedBy: row.requestedByName,
    requestedAt: row.createdAt.toISOString(),
    reviewedBy: row.reviewedByName ?? "",
    reviewedAt: row.reviewedAt?.toISOString() ?? "",
    reviewNote: row.reviewNote ?? "",
  }));
}

/** Approve (apply) or reject a pending payment correction. */
export async function reviewPaymentCorrection(actor: AuthActor, body: Record<string, unknown>) {
  if (actor.role !== "ADMIN") throw Object.assign(new Error("Only Admin can review payment corrections."), { status: 403 });
  const id = parseBigIntId(body.id, "request id");
  const approve = body.action === "approve";
  if (!approve && body.action !== "reject") throw Object.assign(new Error("Choose approve or reject."), { status: 400 });
  const note = String(body.note ?? "").trim().slice(0, 500) || null;
  if (!approve && !note) throw Object.assign(new Error("Enter the reason for rejecting."), { status: 400 });

  return prisma.$transaction(async (tx) => {
    const request = await tx.paymentCorrectionRequest.findUnique({ where: { id }, include: { bill: true, walletTransaction: true } });
    if (!request) throw Object.assign(new Error("Correction request not found."), { status: 404 });
    const claimed = await tx.paymentCorrectionRequest.updateMany({
      where: { id, status: "PENDING" },
      data: { status: approve ? "APPROVED" : "REJECTED", reviewedByUserId: actor.userId, reviewedByName: actor.displayName, reviewedAt: new Date(), reviewNote: note },
    });
    if (claimed.count === 0) throw Object.assign(new Error("This request was already reviewed."), { status: 409 });

    const audit = { tx, actor, entity: AUDIT_ENTITY.PAYMENT, entityId: request.walletTransactionId };
    if (!approve) {
      await createAuditLog({ ...audit, action: AUDIT_ACTION.REJECT, metadata: { change: "payment_correction_rejected", requestId: id.toString(), note } });
      return { status: "REJECTED" as const };
    }

    const { bill, walletTransaction: payment } = request;
    if (currentAmountPaise(payment) !== request.oldAmountPaise) {
      throw Object.assign(new Error("The payment changed after this request was raised. Reject it and ask the accountant for a new one."), { status: 409 });
    }

    if (!bill) {
      const wallet = await tx.dealerWallet.findUnique({ where: { dealerId: request.dealerId } });
      if (wallet?.status !== "ACTIVE") throw Object.assign(new Error("This dealer is no longer on advance terms. Reject this request."), { status: 422 });

      const meta = jsonObject(payment.metadata);
      const oldDate = normalizeDateOnly(request.oldPaymentDate) ?? null;
      const newDate = normalizeDateOnly(request.newPaymentDate) as string;
      const from = { amount: money(request.oldAmountPaise), paymentDate: oldDate };
      const to = { amount: money(request.newAmountPaise), paymentDate: newDate };
      const changes = [
        from.amount !== to.amount ? `amount Rs ${from.amount} -> Rs ${to.amount}` : "",
        oldDate !== newDate ? `date ${oldDate} -> ${newDate}` : "",
      ].filter(Boolean).join(", ");

      const delta = request.newAmountPaise - request.oldAmountPaise;
      let walletBalance = money(wallet.balancePaise);
      if (delta !== BigInt(0)) {
        const entry = await applyWalletAdjustment(tx, request.dealerId, money(delta < BigInt(0) ? -delta : delta), {
          direction: delta < BigInt(0) ? "debit" : "credit",
          correction: true,
          idempotencyKey: `payment-correction:${id}`,
          reference: payment.reference || `CORR-${id}`,
          note: `Payment correction: ${changes}. ${request.reason}`,
          metadata: { correctsTransactionId: payment.id.toString() },
          actor: { userId: actor.userId, role: actor.role, displayName: actor.displayName },
        });
        walletBalance = entry.balanceAfter as number;
      }

      const updated = await tx.walletTransaction.updateMany({
        where: { id: payment.id },
        data: {
          note: `${payment.note ?? ""} [corrected: ${changes} on ${new Date().toISOString().slice(0, 10)}]`.trim(),
          metadata: {
            ...meta,
            paymentDate: newDate,
            correctedAmountPaise: request.newAmountPaise.toString(),
            corrections: [...(Array.isArray(meta.corrections) ? meta.corrections : []), { requestId: id.toString(), approvedBy: actor.displayName, approvedAt: new Date().toISOString(), from, to }],
          } as Prisma.InputJsonValue,
        },
      });
      if (updated.count !== 1) throw Object.assign(new Error("The payment changed while approving. Reload and try again."), { status: 409 });
      await createAuditLog({
        ...audit, action: AUDIT_ACTION.APPROVE, oldValues: from, newValues: { ...to, walletBalance },
        metadata: { change: "payment_correction_approved", requestId: id.toString(), reason: request.reason, note },
      });
      return { status: "APPROVED" as const, walletBalance };
    }

    const billPayments = await tx.walletTransaction.findMany({ where: { dealerId: bill.dealerId, ...ledgerPaymentsOnBill(bill.id) }, select: { id: true, amountPaise: true, metadata: true } });
    const settled = await tx.walletSettlementApplication.aggregate({ where: { billId: bill.id }, _sum: { amountPaise: true } });
    const sourcesPaise = billPayments.reduce((sum, row) => sum + row.amountPaise, settled._sum.amountPaise ?? BigInt(0));
    const paidAmountPaise = correctedPaidPaise(bill, sourcesPaise, request.oldAmountPaise, request.newAmountPaise);

    // The bill's last payment date: the latest of its payments, with this one's corrected date.
    const oldDate = normalizeDateOnly(request.oldPaymentDate) ?? null;
    const newDate = normalizeDateOnly(request.newPaymentDate) as string;
    let lastPaymentDate = bill.lastPaymentDate;
    if (oldDate !== newDate) {
      const dates = billPayments.filter((row) => row.id !== payment.id).flatMap((row) => metaDate(jsonObject(row.metadata).paymentDate) ?? []);
      const current = normalizeDateOnly(bill.lastPaymentDate);
      if (current && current !== oldDate) dates.push(current);
      dates.push(newDate);
      lastPaymentDate = new Date(`${dates.sort()[dates.length - 1]}T00:00:00.000Z`);
    }

    const from = { amount: money(request.oldAmountPaise), paymentDate: oldDate, mode: request.oldMode, reference: request.oldReference };
    const to = { amount: money(request.newAmountPaise), paymentDate: newDate, mode: request.newMode, reference: request.newReference };
    const meta = jsonObject(payment.metadata);
    const amountNote = request.oldAmountPaise !== request.newAmountPaise ? ` ${from.amount} -> ${to.amount}` : "";
    const paymentUpdate = await tx.walletTransaction.updateMany({
      where: { id: payment.id, amountPaise: request.oldAmountPaise },
      data: {
        amountPaise: request.newAmountPaise,
        // Same fallbacks recordLedgerPayment uses when the reference is blank.
        reference: request.newReference || (bill.isStandalone ? bill.billNumber : bill.orderNumber) || null,
        note: `${payment.note ?? ""} [corrected${amountNote} on ${new Date().toISOString().slice(0, 10)}]`.trim(),
        metadata: {
          ...meta,
          paymentDate: newDate,
          paymentMode: request.newMode,
          creditNote: request.newMode === "Credit Note",
          orderNumber: bill.isStandalone ? null : bill.orderNumber || request.newReference || null,
          corrections: [...(Array.isArray(meta.corrections) ? meta.corrections : []), { requestId: id.toString(), approvedBy: actor.displayName, approvedAt: new Date().toISOString(), from, to }],
        } as Prisma.InputJsonValue,
      },
    });
    const billUpdate = await tx.ledgerBill.updateMany({
      where: { id: bill.id, paidAmountPaise: bill.paidAmountPaise, billAmountPaise: bill.billAmountPaise },
      data: { paidAmountPaise, lastPaymentDate },
    });
    if (paymentUpdate.count !== 1 || billUpdate.count !== 1) {
      throw Object.assign(new Error("The payment or bill changed while approving. Reload and try again."), { status: 409 });
    }
    await createAuditLog({
      ...audit, action: AUDIT_ACTION.APPROVE,
      oldValues: { ...from, billPaid: money(bill.paidAmountPaise) },
      newValues: { ...to, billPaid: money(paidAmountPaise) },
      metadata: { change: "payment_correction_approved", requestId: id.toString(), billId: bill.id.toString(), billNumber: bill.billNumber, reason: request.reason, note },
    });
    return { status: "APPROVED" as const, billPaid: money(paidAmountPaise) };
  });
}
