/* The dealer's own order report: counts, products, speed and what was turned down.
   Kept free of the database so it can be tested alone; the route loads the orders. */

export type ReportLine = {
  productKey: string; // upper-cased catalogue number
  product: string;
  catalogueNumber: string;
  category: string;
  pieces: number;
  valuePaise: number;
};

export type ReportOrder = {
  id: string;
  orderNumber: string;
  orderDate: string; // ISO
  status: string;
  acceptanceStatus: string;
  rsmApprovalStatus: string;
  fulfilmentStatus: string;
  valuePaise: number; // net payable
  acceptedAt: string | null;
  firstDispatchAt: string | null;
  completedAt: string | null;
  rsmNote: string | null;
  acceptanceNote: string | null;
  cancellationReason: string | null;
  lines: ReportLine[];
};

export type Stage = "pending" | "dispatched" | "completed" | "declined" | "cancelled";

const REPEAT_MIN_ORDERS = 3;
const REORDER_GAP_DAYS = 90;
const LIST_SIZE = 10;
const DAY_MS = 86_400_000;

const rupees = (paise: number) => Math.round(paise / 100);

/** Fully dispatched reads as dispatched; completed is the later delivered step. */
export function orderStage(order: ReportOrder): Stage {
  if (order.status === "CANCELLED") return "cancelled";
  if (order.status === "DECLINED" || order.rsmApprovalStatus === "DECLINED" || order.acceptanceStatus === "DECLINED") return "declined";
  if (order.status === "COMPLETED" || order.fulfilmentStatus === "COMPLETED") return "completed";
  if (order.status === "DISPATCHED" || order.fulfilmentStatus === "DISPATCHED") return "dispatched";
  return "pending";
}

function median(values: number[]) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Typical hours between two timestamps across orders, ignoring orders that haven't reached the step. */
function speed(orders: ReportOrder[], start: (o: ReportOrder) => string | null, end: (o: ReportOrder) => string | null) {
  const hours = orders.flatMap((order) => {
    const a = start(order);
    const b = end(order);
    const gap = a && b ? (Date.parse(b) - Date.parse(a)) / 3_600_000 : NaN;
    return Number.isFinite(gap) && gap >= 0 ? [gap] : [];
  });
  const typical = median(hours);
  return { hours: typical === null ? null : Math.round(typical * 10) / 10, orders: hours.length };
}

type ProductTally = { key: string; product: string; catalogueNumber: string; category: string; pieces: number; valuePaise: number; orders: Set<string>; lastOrdered: string };

function tallyProducts(orders: ReportOrder[]) {
  const products = new Map<string, ProductTally>();
  for (const order of orders) {
    for (const line of order.lines) {
      const row = products.get(line.productKey) ?? {
        key: line.productKey, product: line.product, catalogueNumber: line.catalogueNumber, category: line.category,
        pieces: 0, valuePaise: 0, orders: new Set<string>(), lastOrdered: "",
      };
      row.pieces += line.pieces;
      row.valuePaise += line.valuePaise;
      row.orders.add(order.id);
      if (order.orderDate > row.lastOrdered) row.lastOrdered = order.orderDate;
      products.set(line.productKey, row);
    }
  }
  return Array.from(products.values(), ({ orders: ids, valuePaise, ...row }) => ({ ...row, value: rupees(valuePaise), orders: ids.size }));
}

/**
 * `from`/`to` are yyyy-mm-dd bounds on the order date (empty = open). Products not
 * reordered lately look at the whole history, since they are about what stopped.
 */
export function buildDealerOrderReport(allOrders: ReportOrder[], range: { from?: string; to?: string }, now = new Date()) {
  const inRange = allOrders.filter((order) => {
    const day = order.orderDate.slice(0, 10);
    return (!range.from || day >= range.from) && (!range.to || day <= range.to);
  });
  const staged = inRange.map((order) => ({ order, stage: orderStage(order) }));
  const live = staged.filter(({ stage }) => stage !== "declined" && stage !== "cancelled").map(({ order }) => order);
  const count = (stage: Stage) => staged.filter((row) => row.stage === stage).length;

  const products = tallyProducts(live);
  const pieces = products.reduce((sum, row) => sum + row.pieces, 0);

  const categories = new Map<string, { category: string; pieces: number; valuePaise: number }>();
  for (const order of live) {
    for (const line of order.lines) {
      const row = categories.get(line.category) ?? { category: line.category, pieces: 0, valuePaise: 0 };
      row.pieces += line.pieces;
      row.valuePaise += line.valuePaise;
      categories.set(line.category, row);
    }
  }

  const byPieces = <T extends { pieces: number; product?: string; category?: string }>(a: T, b: T) =>
    b.pieces - a.pieces || String(a.product ?? a.category).localeCompare(String(b.product ?? b.category));

  const cutoff = new Date(now.getTime() - REORDER_GAP_DAYS * DAY_MS).toISOString();
  const everLive = allOrders.filter((order) => {
    const stage = orderStage(order);
    return stage !== "declined" && stage !== "cancelled";
  });

  return {
    totals: {
      orders: live.length,
      pieces,
      value: rupees(live.reduce((sum, order) => sum + order.valuePaise, 0)),
      pending: count("pending"),
      awaitingApproval: staged.filter(({ order, stage }) => stage === "pending" && order.acceptanceStatus !== "ACCEPTED").length,
      dispatched: count("dispatched"),
      completed: count("completed"),
    },
    categories: Array.from(categories.values(), ({ valuePaise, ...row }) => ({
      ...row,
      value: rupees(valuePaise),
      share: pieces > 0 ? Math.round((row.pieces / pieces) * 1000) / 10 : 0,
    })).sort(byPieces),
    topProducts: [...products].sort(byPieces).slice(0, LIST_SIZE),
    repeatProducts: products
      .filter((row) => row.orders >= REPEAT_MIN_ORDERS)
      .sort((a, b) => b.orders - a.orders || byPieces(a, b))
      .slice(0, LIST_SIZE),
    notReordered: tallyProducts(everLive)
      .filter((row) => row.lastOrdered < cutoff)
      .sort(byPieces)
      .slice(0, LIST_SIZE),
    speed: {
      toAccept: speed(live, (o) => o.orderDate, (o) => o.acceptedAt),
      toDispatch: speed(live, (o) => o.acceptedAt, (o) => o.firstDispatchAt),
      toComplete: speed(live, (o) => o.orderDate, (o) => o.completedAt),
    },
    declined: staged
      .filter(({ stage }) => stage === "declined" || stage === "cancelled")
      .map(({ order, stage }) => ({
        id: order.id,
        orderNumber: order.orderNumber,
        orderDate: order.orderDate,
        value: rupees(order.valuePaise),
        stage: stage === "cancelled" ? "Cancelled" : order.rsmApprovalStatus === "DECLINED" ? "Declined at approval" : "Declined",
        reason: (stage === "cancelled" ? order.cancellationReason : order.acceptanceNote || order.rsmNote) || "No reason given",
      }))
      .sort((a, b) => b.orderDate.localeCompare(a.orderDate)),
    rules: { repeatMinOrders: REPEAT_MIN_ORDERS, reorderGapDays: REORDER_GAP_DAYS },
  };
}

export type DealerOrderReport = ReturnType<typeof buildDealerOrderReport>;
