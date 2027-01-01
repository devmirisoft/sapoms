"use client";

import { useState } from "react";
import Link from "next/link";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ArrowRight, Download, FileSpreadsheet, X } from "lucide-react";
import DateInput from "@/components/ui/date-input";
import { SegmentedDropdown, type SegItem } from "@/components/SegmentedTabs";
import {
  DIMENSIONS,
  DEALER_FILTER_KEYS,
  type DealerFilters,
  type DealerFilterKey,
  nextDimension,
  type Dimension,
  type FilterKey,
  type InsightFilters,
  type ProductInsights,
  type RankBy,
} from "@/server/reports/productInsights";
import ProductSearchSection from "./ProductSearchSection";

type ProductRow = ProductInsights["products"]["top"][number];
type InsightsData = Omit<ProductInsights, "products" | "acceptedPieces" | "dispatchedPieces"> & {
  groupBy: Dimension;
  rankBy: RankBy;
  products: { top: ProductRow[]; bottom: ProductRow[] };
  acceptedPieces?: number;
  dispatchedPieces?: number;
  detailTotal: number;
  unlinked: { count: number; amount: number };
};

const LEVEL: Record<Dimension, string> = { region: "Region", asm: "ASM", sm: "Sales Manager", city: "City", dealer: "Dealer" };
const FILTER_LABEL: Record<FilterKey, string> = { ...LEVEL, category: "Main category", product: "Product" };
const DROPDOWNS = DIMENSIONS;
const DEALER_FILTER_LABEL: Record<DealerFilterKey, string> = {
  detailCategory: "Category", detailSubcategory: "Subcategory", detailProduct: "Product",
};

type Preset = "today" | "month" | "lastMonth" | "90d" | "fy" | "all" | "custom";
const PRESETS: Array<{ value: Preset; label: string }> = [
  { value: "today", label: "Today" },
  { value: "month", label: "This month" },
  { value: "lastMonth", label: "Last month" },
  { value: "90d", label: "Last 90 days" },
  { value: "fy", label: "This FY" },
  { value: "all", label: "All time" },
];

// en-CA formats as yyyy-mm-dd in the viewer's own calendar day.
const ymd = (date: Date) => date.toLocaleDateString("en-CA");

function presetRange(preset: Preset) {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth();
  if (preset === "today") {
    const today = ymd(now);
    return { from: today, to: today };
  }
  if (preset === "month") return { from: ymd(new Date(y, m, 1)), to: ymd(now) };
  if (preset === "lastMonth") return { from: ymd(new Date(y, m - 1, 1)), to: ymd(new Date(y, m, 0)) };
  if (preset === "90d") return { from: ymd(new Date(y, m, now.getDate() - 89)), to: ymd(now) };
  // The Indian financial year starts on 1 April.
  if (preset === "fy") return { from: ymd(new Date(m >= 3 ? y : y - 1, 3, 1)), to: ymd(now) };
  return { from: "", to: "" };
}

const num = (value: number) => value.toLocaleString("en-IN");
const rupee = (value: number) => `₹${value.toLocaleString("en-IN")}`;

async function fetchInsights(query: string, signal: AbortSignal) {
  const res = await fetch(`/api/admin/reports/product-insights?${query}`, { cache: "no-store", signal });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.success) throw new Error(json?.message || `HTTP ${res.status}`);
  return json.data as InsightsData;
}

function Measure({ row, rankBy }: { row: { pieces: number; value: number }; rankBy: RankBy }) {
  return <span className="tabular-nums font-semibold">{rankBy === "value" ? rupee(row.value) : `${num(row.pieces)} pcs`}</span>;
}

function ProductList({ title, tone, rows, rankBy }: { title: string; tone: string; rows: ProductRow[]; rankBy: RankBy }) {
  return (
    <div className="min-w-0">
      <div className={`mb-2 text-xs font-bold ${tone}`}>{title}</div>
      {rows.length === 0 ? <div className="py-2 text-sm text-gray-500">None</div> : rows.map((row) => (
        <div key={row.key} className="flex items-center justify-between gap-3 border-b border-gray-100 py-2 text-sm">
          <span className="min-w-0">
            <span className="block truncate font-semibold text-gray-900">{row.label}</span>
            <span className="text-xs text-gray-500">{row.pieces > 0 ? `${row.dealers} dealer${row.dealers === 1 ? "" : "s"} · ${row.orders} order${row.orders === 1 ? "" : "s"}` : "No bills in this range"}</span>
          </span>
          <Measure row={row} rankBy={rankBy} />
        </div>
      ))}
    </div>
  );
}

/** Admin / NSM: what was billed, by category and product, down to region, ASM, sales manager, city and dealer. */
export default function ProductInsightsPage() {
  const [preset, setPreset] = useState<Preset>("fy");
  const [range, setRange] = useState(() => presetRange("fy"));
  const [filters, setFilters] = useState<InsightFilters>({});
  const [groupBy, setGroupBy] = useState<Dimension>("region");
  const [rankBy, setRankBy] = useState<RankBy>("pieces");
  const [search, setSearch] = useState("");
  const [dealerFilters, setDealerFilters] = useState<DealerFilters>({});
  const detailSearch = search.trim();
  const today = ymd(new Date());

  const query = new URLSearchParams({
    ...(range.from ? { from: range.from } : {}),
    ...(range.to ? { to: range.to } : {}),
    groupBy,
    rankBy,
    ...(filters as Record<string, string>),
    ...dealerFilters,
    ...(detailSearch ? { detailSearch } : {}),
  }).toString();
  const insightsQ = useQuery({ queryKey: ["productInsights", "dealer-export-filters", query], queryFn: ({ signal }) => fetchInsights(query, signal), placeholderData: keepPreviousData });
  const data = insightsQ.data;

  const setFilter = (key: FilterKey, value: string) =>
    setFilters((current) => {
      const next = { ...current };
      if (value) next[key] = value;
      else delete next[key];
      return next;
    });
  const setDealerFilter = (key: DealerFilterKey, value: string) => {
    setDealerFilters((current) => {
      const next = { ...current };
      for (const downstream of DEALER_FILTER_KEYS.slice(DEALER_FILTER_KEYS.indexOf(key))) delete next[downstream];
      if (value) next[key] = value;
      return next;
    });
  };
  const pickPreset = (next: Preset) => {
    setPreset(next);
    setRange(presetRange(next));
  };
  // A row in the leaderboard filters to it and shows the level below.
  const drill = (key: string) => {
    setFilter(groupBy, key);
    setGroupBy(nextDimension(groupBy));
  };

  const activeFilters = (Object.keys(FILTER_LABEL) as FilterKey[]).filter((key) => filters[key]);
  const maxCategory = Math.max(1, ...(data?.categories ?? []).map((row) => row[rankBy]));
  const detailLoading = insightsQ.isPending || insightsQ.isPlaceholderData;
  const detail = detailLoading ? [] : data?.detail ?? [];
  const rangeText = range.from || range.to ? `${range.from || "start"} to ${range.to || "today"}` : "all time";

  return (
    <div className="min-h-screen bg-gray-50 px-4 py-6 sm:px-6" style={{ fontFamily: "'DM Sans','Helvetica Neue',sans-serif" }}>
      <div className="mx-auto flex max-w-[1500px] flex-col gap-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="text-xs font-semibold uppercase tracking-wide text-[#00494B]">Reports</div>
            <h1 className="mt-1 text-2xl font-bold tracking-tight text-gray-900">Product Insights</h1>
            <p className="mt-1 text-sm text-gray-600">
              Total orders use the order date ({rangeText}). Accepted and dispatched pieces use their respective event dates. Billed orders, billed pieces, and sales use the bill date. Sales are after discounts and before GST.
            </p>
          </div>
          <a
            href={`/api/admin/reports/product-insights?${query}&format=xlsx`}
            aria-label="Download Excel"
            className="inline-flex items-center gap-2 self-start rounded-xl bg-[#02474C] px-4 py-2 text-sm font-semibold text-white hover:bg-[#007C80] sm:self-auto"
          >
            <Download size={16} className="shrink-0" aria-hidden="true" /> Download <FileSpreadsheet size={16} className="shrink-0" aria-hidden="true" />
          </a>
        </div>

        {/* Filters */}
        <div className="flex flex-col gap-3 rounded-2xl border border-gray-200 bg-white p-4">
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex flex-wrap gap-0.5 rounded-xl bg-gray-100 p-1" role="group" aria-label="Report date range">
              {PRESETS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={preset === option.value}
                  onClick={() => pickPreset(option.value)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold ${preset === option.value ? "bg-white text-gray-900 shadow-sm" : "text-gray-600"}`}
                >
                  {option.label}
                </button>
              ))}
            </div>
            <label className="flex items-center gap-2 text-xs font-semibold text-gray-600">
              From
              <DateInput className="w-28 pl-1 pr-7" value={range.from} max={range.to || today} onChange={(event) => { setPreset("custom"); setRange((r) => ({ ...r, from: event.target.value })); }} />
            </label>
            <label className="flex items-center gap-2 text-xs font-semibold text-gray-600">
              To
              <DateInput className="w-28 pl-1 pr-7" value={range.to} min={range.from} max={today} onChange={(event) => { setPreset("custom"); setRange((r) => ({ ...r, to: event.target.value })); }} />
            </label>
            <div className="flex-1" />
            <div className="inline-flex gap-0.5 rounded-xl bg-gray-100 p-1" role="group" aria-label="Rank by">
              {(["pieces", "value"] as RankBy[]).map((option) => (
                <button
                  key={option}
                  type="button"
                  aria-pressed={rankBy === option}
                  onClick={() => setRankBy(option)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold ${rankBy === option ? "bg-white text-gray-900 shadow-sm" : "text-gray-600"}`}
                >
                  {option === "pieces" ? "Rank by pieces" : "Rank by ₹ net"}
                </button>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {DROPDOWNS.map((key) => {
              const options = data?.options[key] ?? [];
              const items: SegItem[] = [
                { value: "", label: `All ${key === "sm" ? "sales managers" : key === "asm" ? "ASMs" : key === "city" ? "cities" : `${key}s`}`, tone: "neutral" },
                ...options.map((option) => ({ value: option.key, label: option.label, tone: "emerald" as const })),
              ];
              return (
                <SegmentedDropdown
                  key={key}
                  label={FILTER_LABEL[key]}
                  value={filters[key] ?? ""}
                  onChange={(next) => setFilter(key, next)}
                  items={items}
                  disabled={options.length === 0 && !filters[key]}
                />
              );
            })}
          </div>
          {activeFilters.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-semibold text-gray-600">Filtered to:</span>
              {activeFilters.map((key) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setFilter(key, "")}
                  aria-label={`Remove ${FILTER_LABEL[key]} filter`}
                  className="inline-flex items-center gap-1 rounded-full border border-[#00494B]/30 bg-[#00494B]/5 px-2.5 py-1 font-semibold text-[#00494B]"
                >
                  {FILTER_LABEL[key]}: {data?.filterLabels[key] ?? filters[key]} <X size={12} />
                </button>
              ))}
              <button type="button" onClick={() => { setFilters({}); setGroupBy("region"); }} className="font-semibold text-gray-600 underline">
                Clear all
              </button>
            </div>
          )}
        </div>

        <ProductSearchSection range={range} filters={filters} rankBy={rankBy} />

        {insightsQ.isError && (
          <div className="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">{(insightsQ.error as Error).message || "Failed to load the report."}</div>
        )}
        {!!data?.unlinked.count && (
          <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            {num(data.unlinked.count)} bill{data.unlinked.count === 1 ? "" : "s"} in this date range ({rupee(data.unlinked.amount)}, all dealers) {data.unlinked.count === 1 ? "isn't" : "aren't"} linked to a shipment, so {data.unlinked.count === 1 ? "its" : "their"} products aren&apos;t counted here. Opening balances stay that way; other bills can be linked from Dispatch Tracking.
          </div>
        )}

        {/* KPIs */}
        <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
          {[
            ["Pieces accepted", data?.acceptedPieces != null ? num(data.acceptedPieces) : "—"],
            ["Pieces dispatched", data?.dispatchedPieces != null ? num(data.dispatchedPieces) : "—"],
            ["Pieces billed", data ? num(data.totals.pieces) : "—"],
            ["Total orders", data ? num(data.totalOrders) : "—"],
            ["Billed orders", data ? num(data.totals.orders) : "—"],
            ["Total sales", data ? rupee(data.totals.value) : "—"],
            ["Products", data ? num(data.totals.products) : "—"],
          ].map(([label, value]) => (
            <div key={label} className="rounded-2xl border border-gray-200 bg-white p-4">
              <div className="text-xs font-semibold text-gray-600">{label}</div>
              <div className="mt-2 text-2xl font-bold tabular-nums text-gray-900">{value}</div>
            </div>
          ))}
        </div>

        {/* Categories + products */}
        <div className="grid gap-4 lg:grid-cols-2">
          <section className="min-w-0 rounded-2xl border border-gray-200 bg-white p-5">
            <h2 className="text-base font-bold text-gray-900">Main categories</h2>
            <p className="mt-1 text-xs text-gray-600">Share of {rankBy === "value" ? "ordered net value" : "pieces ordered"}, by order date</p>
            <div className="mt-4 flex flex-col gap-1">
              {insightsQ.isPending ? <div className="py-8 text-center text-sm text-gray-500">Loading…</div>
                : data?.categories.map((row) => (
                  <div key={row.key} className="grid grid-cols-[minmax(0,160px)_1fr_auto_48px] items-center gap-3 rounded-lg px-2 py-1.5 text-sm">
                    <span className="truncate font-semibold text-gray-900">{row.label}</span>
                    <span className="h-2.5 overflow-hidden rounded-full bg-gray-100">
                      <span className="block h-full rounded-full bg-[#00494B]" style={{ width: `${(row[rankBy] / maxCategory) * 100}%` }} />
                    </span>
                    <Measure row={row} rankBy={rankBy} />
                    <span className="text-right text-xs tabular-nums text-gray-600">{row.share}%</span>
                  </div>
                ))}
            </div>
          </section>

          <section className="min-w-0 rounded-2xl border border-gray-200 bg-white p-5">
            <h2 className="text-base font-bold text-gray-900">Products</h2>
            <p className="mt-1 text-xs text-gray-600">
              Most and least billed products, by bill date
            </p>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <ProductList title="Top 10" tone="text-emerald-700" rows={data?.products.top ?? []} rankBy={rankBy} />
              <ProductList title="Bottom 10" tone="text-red-700" rows={data?.products.bottom ?? []} rankBy={rankBy} />
            </div>
          </section>
        </div>

        {/* Leaderboard */}
        <section className="rounded-2xl border border-gray-200 bg-white p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-bold text-gray-900">By {LEVEL[groupBy]}</h2>
              <p className="mt-1 text-xs text-gray-600">Sales manager = the one on the order when it was placed. Pick a row to go one level down.</p>
            </div>
            <div className="inline-flex flex-wrap gap-0.5 rounded-xl bg-gray-100 p-1" role="group" aria-label="Group by">
              {DIMENSIONS.map((level) => (
                <button
                  key={level}
                  type="button"
                  aria-pressed={groupBy === level}
                  onClick={() => setGroupBy(level)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold ${groupBy === level ? "bg-white text-gray-900 shadow-sm" : "text-gray-600"}`}
                >
                  {LEVEL[level]}
                </button>
              ))}
            </div>
          </div>
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[820px] text-sm">
              <thead>
                <tr className="border-b border-gray-200 text-left text-xs font-semibold text-gray-600">
                  <th className="px-2 py-2">#</th><th className="px-2 py-2">{LEVEL[groupBy]}</th>
                  <th className="px-2 py-2 text-right">Pieces</th><th className="px-2 py-2 text-right">₹ Net</th>
                  <th className="px-2 py-2 text-right">Orders</th><th className="px-2 py-2 text-right">Dealers</th>
                  <th className="px-2 py-2">Top product</th><th className="px-2 py-2">Top main category</th>
                </tr>
              </thead>
              <tbody>
                {data?.leaderboard.map((row, index) => (
                  <tr key={row.key} className="border-b border-gray-100">
                    <td className="px-2 py-2 tabular-nums text-gray-500">{index + 1}</td>
                    <td className="px-2 py-2">
                      <button type="button" onClick={() => drill(row.key)} className="text-left font-semibold text-[#00494B] hover:underline">{row.label}</button>
                    </td>
                    <td className="px-2 py-2 text-right tabular-nums font-semibold">{num(row.pieces)}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{rupee(row.value)}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{num(row.orders)}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{num(row.dealers)}</td>
                    <td className="max-w-[260px] truncate px-2 py-2">{row.topProduct}</td>
                    <td className="px-2 py-2">{row.topCategory}</td>
                  </tr>
                ))}
                {data?.leaderboard.length === 0 && (
                  <tr><td colSpan={8} className="px-2 py-8 text-center text-gray-500">Nothing billed for these filters.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* Detail */}
        <section className="rounded-2xl border border-gray-200 bg-white p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="text-base font-bold text-gray-900">Dealer details</h2>
              <p className="mt-1 text-xs text-gray-600">
                {data && data.detailTotal > data.detail.length
                  ? `Showing the top ${num(data.detail.length)} of ${num(data.detailTotal)} rows; the Excel download has them all.`
                  : "TSV is billed sales before GST. Order value is the full payable amount for matching orders, including unbilled orders."}
              </p>
            </div>
          </div>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <label className="flex w-full max-w-72 flex-col gap-1 text-xs font-semibold text-gray-600">
              Dealer search
              <input
                type="search"
                maxLength={200}
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search dealer, SM, region"
                className="rounded-xl border border-gray-200 px-3 py-2 text-sm font-normal text-gray-900"
              />
            </label>
            {DEALER_FILTER_KEYS.map((key, index) => {
              const label = DEALER_FILTER_LABEL[key];
              const options = data?.dealerOptions?.[key] ?? [];
              const value = dealerFilters[key] ?? "";
              return (
                <label key={key} className="flex w-full max-w-60 flex-col gap-1 text-xs font-semibold text-gray-600 sm:w-44">
                  {label}
                  <select
                    value={value}
                    onChange={(event) => setDealerFilter(key, event.target.value)}
                    disabled={detailLoading || (index > 0 && !dealerFilters[DEALER_FILTER_KEYS[index - 1]])}
                    className="w-full rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm font-normal text-gray-900 disabled:bg-gray-50 disabled:text-gray-400"
                  >
                    <option value="">{`All ${label.toLowerCase() === "category" ? "categories" : label === "Subcategory" ? "subcategories" : "products"}`}</option>
                    {value && !options.some((option) => option.key === value) && <option value={value}>{value}</option>}
                    {options.map((option) => <option key={option.key} value={option.key}>{option.label}</option>)}
                  </select>
                </label>
              );
            })}
            {Object.keys(dealerFilters).length > 0 && (
              <button type="button" onClick={() => setDealerFilters({})} className="px-2 py-2 text-sm font-semibold text-[#00494B] hover:underline">
                Clear product filters
              </button>
            )}
          </div>
          <div className="mt-4 max-h-[560px] overflow-auto">
            <table className="w-full min-w-[740px] text-sm">
              <thead className="sticky top-0 bg-white">
                <tr className="border-b border-gray-200 text-left text-xs font-semibold text-gray-600">
                  <th className="px-2 py-2">Dealer name</th>
                  <th className="px-2 py-2">SM</th>
                  <th className="px-2 py-2">Region</th>
                  <th className="px-2 py-2 text-right">Total sales value (TSV)</th>
                  <th className="px-2 py-2 text-right">Total orders</th>
                  <th className="px-2 py-2 text-right">Value of all orders</th>
                  <th scope="col" className="px-2 py-2"><span className="sr-only">Product details</span></th>
                </tr>
              </thead>
              <tbody>
                {detail.map((row) => {
                  const detailQuery = new URLSearchParams(query);
                  detailQuery.delete("dealer");
                  detailQuery.delete("detailSearch");
                  detailQuery.set("sm", row.smId);
                  detailQuery.set("region", row.regionKey);
                  return (
                    <tr key={row.key} className="border-b border-gray-100">
                      <td className="px-2 py-2 font-semibold">{row.dealer}</td>
                      <td className="px-2 py-2">{row.sm}</td>
                      <td className="px-2 py-2">{row.region}</td>
                      <td className="px-2 py-2 text-right tabular-nums">{rupee(row.totalSales)}</td>
                      <td className="px-2 py-2 text-right tabular-nums">{num(row.totalOrders)}</td>
                      <td className="px-2 py-2 text-right tabular-nums">{rupee(row.orderValue)}</td>
                      <td className="px-2 py-2 text-right">
                        {row.dealerId && (
                          <Link
                            href={`/dashboard/admin/reports/product-insights/dealers/${encodeURIComponent(row.dealerId)}?${detailQuery}`}
                            className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-2 py-1 font-semibold text-[#00494B] hover:bg-gray-100"
                          >
                            View in detail <ArrowRight size={14} aria-hidden="true" />
                          </Link>
                        )}
                      </td>
                    </tr>
                  );
                })}
                {(detailLoading || detail.length === 0) && (
                  <tr>
                    <td colSpan={7} className="px-2 py-8 text-center text-gray-500">
                      {detailLoading ? "Loading dealer details..." : insightsQ.isError ? "Dealer details could not be loaded." : "No dealers match these filters."}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
}
