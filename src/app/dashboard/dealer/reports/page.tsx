"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import DateInput from "@/components/ui/date-input";
import { SaleChartPanel, STAFF_PANEL_CSS } from "@/components/dashboard/StaffSalesPanels";
import type { DealerOrderReport } from "@/server/reports/dealerOrderReport";

type Preset = "month" | "3m" | "fy" | "all" | "custom";
const PRESETS: Array<{ value: Preset; label: string }> = [
  { value: "month", label: "This month" },
  { value: "3m", label: "Last 3 months" },
  { value: "fy", label: "This FY" },
  { value: "all", label: "All time" },
];

// en-CA formats as yyyy-mm-dd in the viewer's own calendar day.
const ymd = (date: Date) => date.toLocaleDateString("en-CA");

function presetRange(preset: Preset) {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth();
  if (preset === "month") return { from: ymd(new Date(y, m, 1)), to: ymd(now) };
  if (preset === "3m") return { from: ymd(new Date(y, m - 2, 1)), to: ymd(now) };
  // The Indian financial year starts on 1 April.
  if (preset === "fy") return { from: ymd(new Date(m >= 3 ? y : y - 1, 3, 1)), to: ymd(now) };
  return { from: "", to: "" };
}

const num = (value: number) => value.toLocaleString("en-IN");
const rupee = (value: number) => `₹${value.toLocaleString("en-IN")}`;
const shortDate = (iso: string) => new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });

/** 30 → "30 hrs", 72 → "3 days". */
function duration(hours: number | null) {
  if (hours === null) return "—";
  if (hours < 48) return `${Math.round(hours)} hr${Math.round(hours) === 1 ? "" : "s"}`;
  return `${Math.round((hours / 24) * 10) / 10} days`;
}

async function fetchReport(query: string) {
  const res = await fetch(`/api/dealer/order-report?${query}`, { cache: "no-store" });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.success) throw new Error(json?.message || `HTTP ${res.status}`);
  return json.data as DealerOrderReport;
}

const card = "rounded-3xl border border-black/5 bg-white/90 p-5 shadow-[0_1px_2px_rgba(0,0,0,.02),0_10px_34px_rgba(0,0,0,.045)]";

function ProductRows({ rows, empty, meta }: { rows: DealerOrderReport["topProducts"]; empty: string; meta: (row: DealerOrderReport["topProducts"][number]) => string }) {
  if (rows.length === 0) return <div className="py-6 text-center text-sm text-gray-500">{empty}</div>;
  return (
    <ol className="flex flex-col">
      {rows.map((row, index) => (
        <li key={row.key} className="grid grid-cols-[24px_minmax(0,1fr)_auto] items-center gap-3 border-b border-gray-100 py-2 text-sm last:border-0">
          <span className="text-xs tabular-nums text-gray-500">{index + 1}</span>
          <span className="min-w-0">
            <span className="block truncate font-semibold text-gray-900">{row.product}</span>
            <span className="text-xs text-gray-600">{row.catalogueNumber} · {row.category}</span>
          </span>
          <span className="text-right text-xs text-gray-600">{meta(row)}</span>
        </li>
      ))}
    </ol>
  );
}

/** `chart` sits left of the report's header and counts, so the counts use the space beside it. */
function OrderReport({ chart }: { chart: ReactNode }) {
  const [preset, setPreset] = useState<Preset>("fy");
  const [range, setRange] = useState(() => presetRange("fy"));
  const today = ymd(new Date());
  const query = new URLSearchParams({ ...(range.from ? { from: range.from } : {}), ...(range.to ? { to: range.to } : {}) }).toString();
  const reportQ = useQuery({ queryKey: ["dealerOrderReport", query], queryFn: () => fetchReport(query), placeholderData: keepPreviousData });
  const report = reportQ.data;
  const t = report?.totals;
  const maxCategory = Math.max(1, ...(report?.categories ?? []).map((row) => row.pieces));

  return (
    <section className="flex flex-col gap-4" aria-labelledby="order-report-title">
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
      {chart}
      <div className="flex flex-col gap-3">
        <div>
          <h2 id="order-report-title" className="text-xl font-bold tracking-tight text-gray-900">Order Report</h2>
          <p className="mt-1 text-sm text-gray-600">Your orders by order date. Value is the net payable shown on each order; declined and cancelled orders are listed separately.</p>
        </div>
        <div className="flex flex-col gap-2">
          <div className="flex gap-0.5 rounded-xl bg-gray-100 p-1" role="group" aria-label="Order date range">
            {PRESETS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={preset === option.value}
                onClick={() => { setPreset(option.value); setRange(presetRange(option.value)); }}
                className={`flex-1 whitespace-nowrap rounded-lg px-2 py-1.5 text-xs font-semibold ${preset === option.value ? "bg-white text-gray-900 shadow-sm" : "text-gray-600"}`}
              >
                {option.label}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-gray-600">
              From
              <DateInput className="w-full min-w-0" value={range.from} max={range.to || today} onChange={(event) => { setPreset("custom"); setRange((r) => ({ ...r, from: event.target.value })); }} />
            </label>
            <label className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-gray-600">
              To
              <DateInput className="w-full min-w-0" value={range.to} min={range.from} max={today} onChange={(event) => { setPreset("custom"); setRange((r) => ({ ...r, to: event.target.value })); }} />
            </label>
          </div>
        </div>

        {reportQ.isError && <div className="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">{(reportQ.error as Error).message}</div>}

        {/* Counts */}
        {/* flex-1 + flex-1 rows: the card stretches to the chart's bottom edge */}
        <div className={`${card} flex flex-1 flex-col divide-y divide-gray-100 py-1`}>
        {[
          { label: "Orders", value: t ? num(t.orders) : "—", sub: "placed in this range" },
          { label: "Pieces ordered", value: t ? num(t.pieces) : "—", sub: "across all products" },
          { label: "Order value", value: t ? rupee(t.value) : "—", sub: "net payable" },
          { label: "Pending", value: t ? num(t.pending) : "—", sub: t ? `${num(t.awaitingApproval)} awaiting approval` : "" },
          { label: "Dispatched", value: t ? num(t.dispatched) : "—", sub: "fully sent, not yet marked delivered" },
          { label: "Completed", value: t ? num(t.completed) : "—", sub: "delivered" },
        ].map((tile) => (
          <div key={tile.label} className="flex flex-1 items-center justify-between gap-3 py-2.5">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-gray-600">{tile.label}</div>
              <div className="text-xs text-gray-500">{tile.sub}</div>
            </div>
            <div className="shrink-0 text-xl font-bold tabular-nums tracking-tight text-gray-900">{tile.value}</div>
          </div>
        ))}
        </div>
      </div>
      </div>

      {/* Products */}
      <div className="grid gap-4 lg:grid-cols-2">
        <div className={card}>
          <h3 className="text-base font-bold text-gray-900">Most ordered products</h3>
          <p className="mt-1 text-xs text-gray-600">By pieces</p>
          <div className="mt-3">
            <ProductRows rows={report?.topProducts ?? []} empty={reportQ.isPending ? "Loading…" : "No orders in this range."} meta={(row) => `${num(row.pieces)} pcs · ${rupee(row.value)}`} />
          </div>
        </div>
        <div className={card}>
          <h3 className="text-base font-bold text-gray-900">Categories</h3>
          <p className="mt-1 text-xs text-gray-600">Share of pieces ordered</p>
          <div className="mt-4 flex flex-col gap-2.5">
            {(report?.categories ?? []).length === 0 && <div className="py-6 text-center text-sm text-gray-500">{reportQ.isPending ? "Loading…" : "No orders in this range."}</div>}
            {report?.categories.map((row) => (
              <div key={row.category} className="grid grid-cols-[minmax(0,150px)_1fr_auto] items-center gap-3 text-sm">
                <span className="truncate font-semibold text-gray-900">{row.category}</span>
                <span className="h-2.5 overflow-hidden rounded-full bg-gray-100">
                  <span className="block h-full rounded-full bg-[#00494B]" style={{ width: `${(row.pieces / maxCategory) * 100}%` }} />
                </span>
                <span className="text-right text-xs tabular-nums text-gray-600">{num(row.pieces)} pcs · {row.share}%</span>
              </div>
            ))}
          </div>
        </div>
        <div className={card}>
          <h3 className="text-base font-bold text-gray-900">Your regulars</h3>
          <p className="mt-1 text-xs text-gray-600">Products in {report?.rules.repeatMinOrders ?? 3} or more orders in this range</p>
          <div className="mt-3">
            <ProductRows rows={report?.repeatProducts ?? []} empty="No product was ordered that often in this range." meta={(row) => `${row.orders} orders · ${num(row.pieces)} pcs`} />
          </div>
        </div>
        <div className={card}>
          <h3 className="text-base font-bold text-gray-900">Not reordered lately</h3>
          <p className="mt-1 text-xs text-gray-600">Bought before, nothing in the last {report?.rules.reorderGapDays ?? 90} days (whole history, not just this range)</p>
          <div className="mt-3">
            <ProductRows rows={report?.notReordered ?? []} empty="Everything you buy has been reordered recently." meta={(row) => `last ${shortDate(row.lastOrdered)} · ${num(row.pieces)} pcs`} />
          </div>
          <Link href="/dashboard/dealer/AddOrderForm" className="mt-3 inline-block text-xs font-semibold text-[#00494B] hover:underline">Place an order →</Link>
        </div>
      </div>

      {/* Speed */}
      <div className={card}>
        <h3 className="text-base font-bold text-gray-900">How fast your orders move</h3>
        <p className="mt-1 text-xs text-gray-600">Typical time (median) for orders in this range that reached each step</p>
        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          {[
            { label: "Order → accepted", value: report?.speed.toAccept },
            { label: "Accepted → first dispatch", value: report?.speed.toDispatch },
            { label: "Order → delivered", value: report?.speed.toComplete },
          ].map((step) => (
            <div key={step.label} className="rounded-2xl bg-gray-50 p-4">
              <div className="text-xs font-semibold text-gray-600">{step.label}</div>
              <div className="mt-1 text-2xl font-bold tabular-nums text-gray-900">{duration(step.value?.hours ?? null)}</div>
              <div className="mt-1 text-xs text-gray-600">{step.value ? `${num(step.value.orders)} order${step.value.orders === 1 ? "" : "s"}` : ""}</div>
            </div>
          ))}
        </div>
      </div>

      {/* Declined & cancelled */}
      <div className={card}>
        <h3 className="text-base font-bold text-gray-900">Declined &amp; cancelled</h3>
        <p className="mt-1 text-xs text-gray-600">Orders in this range that didn&apos;t go through, with the reason given</p>
        {(report?.declined ?? []).length === 0 ? (
          <div className="py-6 text-center text-sm text-gray-500">{reportQ.isPending ? "Loading…" : "None in this range."}</div>
        ) : (
          <div className="mt-3 overflow-x-auto">
            <table className="w-full min-w-[640px] text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-left text-xs font-semibold text-gray-600">
                  <th className="px-2 py-2">Order</th><th className="px-2 py-2">Date</th><th className="px-2 py-2 text-right">Value</th>
                  <th className="px-2 py-2">What happened</th><th className="px-2 py-2">Reason</th>
                </tr>
              </thead>
              <tbody>
                {report?.declined.map((row) => (
                  <tr key={row.id} className="border-b border-gray-100 align-top">
                    <td className="px-2 py-2"><Link href={`/orders/${row.id}`} className="font-semibold text-[#00494B] hover:underline">{row.orderNumber}</Link></td>
                    <td className="whitespace-nowrap px-2 py-2">{shortDate(row.orderDate)}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{rupee(row.value)}</td>
                    <td className="whitespace-nowrap px-2 py-2">{row.stage}</td>
                    <td className="px-2 py-2 text-gray-700">{row.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}

/** The dealer's reports: the admin Sale Chart limited to their own bookings, then their order report. */
export default function DealerReportsPage() {
  return (
    <div className="dealer-reports">
      <style>{`
        .dealer-reports { padding: 28px; display: flex; flex-direction: column; gap: 28px; font-family: 'DM Sans','Helvetica Neue',sans-serif; }
        .dealer-reports .panel {
          padding: 22px; border-radius: 24px; min-width: 0;
          background: rgba(255, 255, 255, 0.88);
          border: 1px solid rgba(60, 60, 67, .075);
          box-shadow: 0 1px 2px rgba(0,0,0,.02), 0 10px 34px rgba(0,0,0,.045);
        }
        .dealer-reports .panel-title { color: #1d1d1f; font-size: 16px; line-height: 1.2; font-weight: 680; letter-spacing: -.022em; }
        .dealer-reports .chart-empty { height: 260px; display: grid; place-items: center; color: #8e8e93; font-size: 12px; }
        .dealer-reports .sale-chart { min-height: 320px; }
        .dealer-reports .sale-panel { grid-column: auto; } /* shared CSS spans 6 of the admin's 12 columns */
        @media (max-width: 560px) { .dealer-reports { padding: 16px; } .dealer-reports .panel { padding: 18px; border-radius: 20px; } }
        ${STAFF_PANEL_CSS}
      `}</style>
      <OrderReport chart={<SaleChartPanel enabled endpoint="/api/dealer/sales-summary" />} />
    </div>
  );
}
