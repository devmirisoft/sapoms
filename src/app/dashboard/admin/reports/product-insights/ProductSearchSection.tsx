"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Search, X } from "lucide-react";
import { decodeHtmlEntities } from "@/lib/catalogue";
import { PLACES, type InsightFilters, type Place, type PlacePicks, type ProductSearch, type RankBy } from "@/server/reports/productInsights";

type SearchData = ProductSearch & { known: boolean; suggestions: Array<{ sku: string; name: string }> };
type ShareRow = ProductSearch["sizes"][number];

const PLACE_LABEL: Record<Place, string> = { region: "Region", state: "State", city: "City", dealer: "Dealer" };
const PICK_PARAM = { region: "pickRegion", state: "pickState", city: "pickCity" } as const;

const num = (value: number) => value.toLocaleString("en-IN");
const rupee = (value: number) => `₹${num(value)}`;

async function fetchSearch(query: string, signal: AbortSignal) {
  const res = await fetch(`/api/admin/reports/product-insights?${query}`, { cache: "no-store", signal });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json?.success) throw new Error(json?.message || `HTTP ${res.status}`);
  return json.data as SearchData;
}

function ShareBars({ title, rows, rankBy, picked, onPick }: {
  title: string;
  rows: ShareRow[];
  rankBy: RankBy;
  picked?: string;
  onPick?: (key: string) => void;
}) {
  const max = Math.max(1, ...rows.map((row) => row[rankBy]));
  return (
    <div className="min-w-0 rounded-xl border border-gray-200 p-4">
      <h3 className="text-sm font-bold text-gray-900">{title}</h3>
      <div className="mt-2 flex max-h-80 flex-col gap-1 overflow-y-auto">
        {rows.map((row) => {
          const cells = (
            <>
              <span className="truncate font-semibold text-gray-900" title={row.label}>{row.label}</span>
              <span className="order-last col-span-3 h-2.5 overflow-hidden rounded-full bg-gray-100 sm:order-none sm:col-span-1">
                <span className="block h-full rounded-full bg-[#00494B]" style={{ width: `${(row[rankBy] / max) * 100}%` }} />
              </span>
              <span className="text-right font-semibold tabular-nums">{rankBy === "value" ? rupee(row.value) : `${num(row.pieces)} pcs`}</span>
              <span className="text-right text-xs tabular-nums text-gray-600">{row.share}%</span>
            </>
          );
          // Fixed number columns keep every bar on the same scale; on phones the bar gets its own line.
          const grid = "grid shrink-0 grid-cols-[minmax(0,1fr)_96px_48px] items-center gap-x-3 gap-y-1 sm:grid-cols-[minmax(0,140px)_1fr_96px_48px] rounded-lg px-2 py-1.5 text-left text-sm";
          return onPick ? (
            <button
              key={row.key}
              type="button"
              aria-pressed={picked === row.key}
              onClick={() => onPick(row.key)}
              className={`${grid} ${picked === row.key ? "bg-[#00494B]/10" : "hover:bg-gray-50"}`}
            >
              {cells}
            </button>
          ) : <div key={row.key} className={grid}>{cells}</div>;
        })}
      </div>
    </div>
  );
}

/** Look up one catalogue number: how much was dispatched, and where. */
export default function ProductSearchSection({ range, filters, rankBy }: {
  range: { from: string; to: string };
  filters: InsightFilters;
  rankBy: RankBy;
}) {
  const [input, setInput] = useState("");
  const [catNo, setCatNo] = useState("");
  const [picks, setPicks] = useState<PlacePicks>({});

  const query = new URLSearchParams({
    ...(range.from ? { from: range.from } : {}),
    ...(range.to ? { to: range.to } : {}),
    ...(filters as Record<string, string>),
    rankBy,
    catNo,
    ...Object.fromEntries(Object.entries(picks).map(([place, key]) => [PICK_PARAM[place as keyof PlacePicks], key])),
  }).toString();
  const searchQ = useQuery({
    queryKey: ["productInsights", "cat-no-search", catNo, query],
    queryFn: ({ signal }) => fetchSearch(query, signal),
    enabled: catNo !== "",
    // Keep the charts up while a pick or date loads, but never show one product's figures under another's number.
    placeholderData: (previous, previousQuery) => (previousQuery?.queryKey[2] === catNo ? previous : undefined),
  });
  const data = searchQ.data;

  const search = (value: string) => {
    setInput(value);
    setCatNo(value.trim());
    setPicks({});
  };
  // A pick clears the levels below it, which may not exist inside the new place.
  const pick = (place: keyof PlacePicks, key: string) => setPicks((current) => {
    const next: PlacePicks = {};
    for (const level of ["region", "state", "city"] as const) {
      if (level === place) {
        if (current[place] !== key) next[place] = key;
        break;
      }
      if (current[level]) next[level] = current[level];
    }
    return next;
  });

  const found = !!data && data.places.region.length > 0;
  const dates = range.from || range.to ? `${range.from || "start"} to ${range.to || "today"}` : "all time";

  return (
    <section className="rounded-2xl border border-gray-200 bg-white p-5">
      <h2 className="text-base font-bold text-gray-900">Search a product</h2>
      <p className="mt-1 text-xs text-gray-600">
        See how much of a Cat no was dispatched and where, by dispatch date ({dates}). The filters above apply. Enter 50/8 for one size, or 50 for every 50/x size.
      </p>
      <form
        role="search"
        className="mt-3 flex flex-wrap items-center gap-2"
        onSubmit={(event) => { event.preventDefault(); search(input); }}
      >
        <input
          type="search"
          aria-label="Cat no"
          maxLength={200}
          value={input}
          onChange={(event) => setInput(event.target.value)}
          placeholder="Cat no, e.g. 50/8"
          className="w-full max-w-72 rounded-xl border border-gray-200 px-3 py-2 text-sm text-gray-900"
        />
        <button type="submit" disabled={!input.trim()} className="inline-flex items-center gap-2 rounded-xl bg-[#02474C] px-4 py-2 text-sm font-semibold text-white hover:bg-[#007C80] disabled:opacity-50">
          <Search size={16} aria-hidden="true" /> Search
        </button>
        {catNo && (
          <button type="button" onClick={() => search("")} className="inline-flex items-center gap-1 px-2 py-2 text-sm font-semibold text-[#00494B] hover:underline">
            <X size={14} aria-hidden="true" /> Clear
          </button>
        )}
      </form>

      {catNo && (
        <div className="mt-4" aria-live="polite" aria-busy={searchQ.isFetching}>
          {searchQ.isError ? (
            <p className="text-sm text-red-700">{(searchQ.error as Error).message || "Search failed."}</p>
          ) : !data ? (
            <p className="text-sm text-gray-500">Loading…</p>
          ) : !found ? (
            <div className="text-sm text-gray-700">
              {data.known
                ? <>No {catNo} was dispatched for these dates and filters.</>
                : <>No such Cat no: {catNo}.{data.suggestions.length > 0 && " Close matches:"}</>}
              {data.suggestions.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-2">
                  {data.suggestions.map(({ sku, name }) => (
                    <button key={sku} type="button" title={name} onClick={() => search(sku)} className="rounded-full border border-[#00494B]/30 bg-[#00494B]/5 px-3 py-1 text-xs font-semibold text-[#00494B]">
                      {sku}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <div className={`flex flex-col gap-4 ${searchQ.isPlaceholderData ? "opacity-60" : ""}`}>
              <div className="text-sm font-semibold text-gray-900">
                {data.sizes.length === 1 ? decodeHtmlEntities(data.sizes[0].label) : `${catNo} · ${num(data.sizes.length)} sizes`}
              </div>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                {[
                  ["Pieces dispatched", num(data.totals.pieces)],
                  ["Net value, before GST", rupee(data.totals.value)],
                  ["Orders", num(data.totals.orders)],
                  ["Dealers", num(data.totals.dealers)],
                ].map(([label, value]) => (
                  <div key={label} className="rounded-xl border border-gray-200 p-4">
                    <div className="text-xs font-semibold text-gray-600">{label}</div>
                    <div className="mt-1 text-xl font-bold tabular-nums text-gray-900">{value}</div>
                  </div>
                ))}
              </div>
              {data.sizes.length > 1 && (
                // Names of sizes differ only at the end, where they get cut off, so show the Cat no.
                <ShareBars title="Sizes" rows={data.sizes.map((row) => ({ ...row, label: row.key }))} rankBy={rankBy} onPick={search} />
              )}
              <p className="text-xs text-gray-600">Pick a region, state or city to narrow the charts after it. Pick it again to clear.</p>
              <div className="grid gap-4 lg:grid-cols-2">
                {PLACES.map((place) => (
                  <ShareBars
                    key={place}
                    title={PLACE_LABEL[place]}
                    rows={data.places[place]}
                    rankBy={rankBy}
                    picked={place === "dealer" ? undefined : picks[place]}
                    onPick={place === "dealer" ? undefined : (key) => pick(place, key)}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
