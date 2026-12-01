import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const source = await fs.readFile(path.resolve("src/server/reports/dealerOrderReport.ts"), "utf8");
const transpiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
}).outputText;
const { buildDealerOrderReport, orderStage } = await import(`data:text/javascript;base64,${Buffer.from(transpiled, "utf8").toString("base64")}`);

const flask = { productKey: "F-100", product: "Flask 100 ml", catalogueNumber: "F-100", category: "Flasks", pieces: 10, valuePaise: 50_000 };
const beaker = { productKey: "B-250", product: "Beaker 250 ml", catalogueNumber: "B-250", category: "Beakers", pieces: 4, valuePaise: 20_000 };

let seq = 0;
function order(overrides = {}) {
  seq += 1;
  return {
    id: String(seq), orderNumber: `OM-${seq}`, orderDate: "2026-11-10T06:00:00.000Z",
    status: "ACCEPTED", acceptanceStatus: "ACCEPTED", rsmApprovalStatus: "ACCEPTED", fulfilmentStatus: "PENDING",
    valuePaise: 70_000, acceptedAt: null, firstDispatchAt: null, completedAt: null,
    rsmNote: null, acceptanceNote: null, cancellationReason: null,
    lines: [flask, beaker],
    ...overrides,
  };
}

const now = new Date("2026-11-30T12:00:00Z");

test("stages: cancelled and declined first, then completed, dispatched, else pending", () => {
  assert.equal(orderStage(order({ status: "CANCELLED", fulfilmentStatus: "COMPLETED" })), "cancelled");
  assert.equal(orderStage(order({ status: "AWAITING_ACCEPTANCE", rsmApprovalStatus: "DECLINED" })), "declined");
  assert.equal(orderStage(order({ status: "COMPLETED" })), "completed");
  assert.equal(orderStage(order({ status: "DISPATCHED", fulfilmentStatus: "DISPATCHED" })), "dispatched");
  assert.equal(orderStage(order({ status: "PROCESSING", fulfilmentStatus: "IN_PROCESS" })), "pending");
});

test("totals count live orders only and split pending, dispatched and completed", () => {
  const orders = [
    order({ status: "AWAITING_ACCEPTANCE", acceptanceStatus: "AWAITING" }),
    order({ status: "PROCESSING", fulfilmentStatus: "IN_PROCESS" }),
    order({ status: "DISPATCHED", fulfilmentStatus: "DISPATCHED" }),
    order({ status: "COMPLETED", fulfilmentStatus: "COMPLETED" }),
    order({ status: "CANCELLED", cancellationReason: "Duplicate" }),
  ];
  const { totals, declined } = buildDealerOrderReport(orders, {}, now);
  assert.deepEqual(totals, { orders: 4, pieces: 56, value: 2800, pending: 2, awaitingApproval: 1, dispatched: 1, completed: 1 });
  assert.deepEqual(declined.map((row) => [row.stage, row.reason]), [["Cancelled", "Duplicate"]]);
});

test("the date range bounds orders by their day, inclusive", () => {
  const orders = [order({ orderDate: "2026-10-31T23:00:00.000Z" }), order({ orderDate: "2026-11-01T00:00:00.000Z" }), order({ orderDate: "2026-11-30T10:00:00.000Z" })];
  assert.equal(buildDealerOrderReport(orders, { from: "2026-11-01", to: "2026-11-30" }, now).totals.orders, 2);
});

test("products and categories rank by pieces; repeats need three orders", () => {
  const orders = [order(), order(), order({ lines: [flask] })];
  const report = buildDealerOrderReport(orders, {}, now);
  assert.deepEqual(report.topProducts.map((row) => [row.key, row.pieces, row.orders, row.value]), [["F-100", 30, 3, 1500], ["B-250", 8, 2, 400]]);
  assert.deepEqual(report.categories.map((row) => [row.category, row.share]), [["Flasks", 78.9], ["Beakers", 21.1]]);
  assert.deepEqual(report.repeatProducts.map((row) => row.key), ["F-100"]);
});

test("not reordered lately uses the whole history, ignoring the range and dropped orders", () => {
  const orders = [
    order({ orderDate: "2026-06-01T00:00:00.000Z", lines: [beaker] }),
    order({ orderDate: "2026-11-20T00:00:00.000Z", lines: [flask] }),
    order({ orderDate: "2026-11-25T00:00:00.000Z", status: "CANCELLED", lines: [beaker] }),
  ];
  const report = buildDealerOrderReport(orders, { from: "2026-11-01" }, now);
  assert.deepEqual(report.notReordered.map((row) => [row.key, row.lastOrdered.slice(0, 10)]), [["B-250", "2026-06-01"]]);
});

test("speed is the median, skipping orders that haven't reached the step", () => {
  const orders = [
    order({ orderDate: "2026-11-01T00:00:00Z", acceptedAt: "2026-11-01T02:00:00Z", firstDispatchAt: "2026-11-02T02:00:00Z" }),
    order({ orderDate: "2026-11-01T00:00:00Z", acceptedAt: "2026-11-01T04:00:00Z" }),
    order({ orderDate: "2026-11-01T00:00:00Z", acceptedAt: "2026-11-02T00:00:00Z", completedAt: "2026-11-05T00:00:00Z" }),
    order({ orderDate: "2026-11-01T00:00:00Z" }),
  ];
  const { speed } = buildDealerOrderReport(orders, {}, now);
  assert.deepEqual(speed.toAccept, { hours: 4, orders: 3 });
  assert.deepEqual(speed.toDispatch, { hours: 24, orders: 1 });
  assert.deepEqual(speed.toComplete, { hours: 96, orders: 1 });
});

test("declined orders carry the reviewer's note and where they were turned down", () => {
  const orders = [
    order({ orderDate: "2026-11-02T00:00:00Z", rsmApprovalStatus: "DECLINED", rsmNote: "Over credit limit" }),
    order({ orderDate: "2026-11-03T00:00:00Z", acceptanceStatus: "DECLINED" }),
  ];
  const { declined } = buildDealerOrderReport(orders, {}, now);
  assert.deepEqual(declined.map((row) => [row.stage, row.reason]), [["Declined", "No reason given"], ["Declined at approval", "Over credit limit"]]);
});
