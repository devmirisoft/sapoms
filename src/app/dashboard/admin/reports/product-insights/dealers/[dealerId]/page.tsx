"use client";

import { use } from "react";
import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft } from "lucide-react";
import { DEALER_FILTER_KEYS, type ProductInsights } from "@/server/reports/productInsights";

type SearchParams = Record<string, string | string[] | undefined>;
const REPORT_PATH = "/dashboard/admin/reports/product-insights";
const REPORT_FILTERS = ["from", "to", "region", "asm", "sm", "city", "category", "product", ...DEALER_FILTER_KEYS] as const;
const num = (value: number) => value.toLocaleString("en-IN");
const rupee = (value: number) => `₹${num(value)}`;

async function fetchDealerDetails(query: string, signal: AbortSignal) {
  const response = await fetch(`/api/admin/reports/product-insights?${query}`, { cache: "no-store", signal });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload?.success) throw new Error(payload?.message || "Dealer details could not be loaded.");
  return payload.data.detail as ProductInsights["detail"];
}

const PRODUCT_STAGES = [
  { key: "acceptedProducts", label: "Accepted", dateLabel: "Acceptance date", tone: "bg-sky-50 text-sky-900" },
  { key: "dispatchedProducts", label: "Dispatched", dateLabel: "Dispatch date", tone: "bg-amber-50 text-amber-900" },
  { key: "products", label: "Billed", dateLabel: "Bill date", tone: "bg-emerald-50 text-emerald-900" },
] as const;

function DealerProductDetails({ row, id }: { row: ProductInsights["detail"][number]; id: string }) {
  type StageProduct = (typeof row.products)[number];
  const products = new Map<string, StageProduct>();
  const stages = PRODUCT_STAGES.map(({ key, ...stage }) => {
    const byProduct = new Map<string, StageProduct>();
    for (const product of row[key] ?? []) {
      products.set(product.key, product);
      byProduct.set(product.key, product);
    }
    return { ...stage, byProduct };
  });
  const rows = [...products.values()].sort((a, b) =>
    a.name.localeCompare(b.name) || a.catalogueNumber.localeCompare(b.catalogueNumber));

  return (
    <section id={id} aria-labelledby={`${id}-heading`} className="overflow-hidden rounded-xl border border-gray-200 bg-white">
      <div className="px-4 py-3">
        <h3 id={`${id}-heading`} className="font-semibold text-gray-900">Products credited to {row.sm}</h3>
        <p className="mt-0.5 text-xs text-gray-600">
          {rows.length
            ? "Each stage uses its own date. Values are after discounts and before GST."
            : "No products were accepted, dispatched, or billed for these filters and dates."}
        </p>
        {!rows.length && row.totalOrders > 0 && (
          <p className="mt-2 text-sm text-gray-600">
            {num(row.totalOrders)} {row.totalOrders === 1 ? "order was" : "orders were"} placed in this range. Their acceptance, dispatch, or billing can fall on a different date.
          </p>
        )}
      </div>
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[620px] table-fixed border-t border-gray-200 text-sm">
            <caption className="sr-only">Pieces and net value by product and stage</caption>
            <thead>
              <tr className="border-b border-gray-200 text-xs">
                <th scope="col" className="w-[34%] bg-gray-50 px-4 py-2.5 text-left text-gray-700">Product</th>
                {stages.map(({ label, dateLabel, tone }) => (
                  <th key={label} scope="col" className={`border-l border-gray-200 px-3 py-2.5 text-right ${tone}`}>
                    {label}
                    <span className="mt-0.5 block font-normal">{dateLabel}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {rows.map((product) => (
                <tr key={product.key}>
                  <th scope="row" className="break-words px-4 py-2.5 text-left font-semibold text-gray-900">
                    {product.name}
                    {product.catalogueNumber && <span className="block text-xs font-normal text-gray-500">{product.catalogueNumber}</span>}
                  </th>
                  {stages.map(({ label, byProduct }) => {
                    const entry = byProduct.get(product.key);
                    return (
                      <td key={label} className="border-l border-gray-100 px-3 py-2.5 text-right tabular-nums">
                        {entry ? (
                          <>
                            <span className="block font-semibold text-gray-900">{num(entry.pieces)} pcs</span>
                            <span className="block text-xs text-gray-600">{rupee(entry.value)}</span>
                          </>
                        ) : (
                          <span className="text-gray-400"><span aria-hidden="true">&#8212;</span><span className="sr-only">No activity</span></span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export default function DealerProductInsightsPage({ params, searchParams }: {
  params: Promise<{ dealerId: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const { dealerId } = use(params);
  const filters = use(searchParams);
  const query = new URLSearchParams({ dealer: dealerId });
  for (const key of REPORT_FILTERS) {
    const value = filters[key];
    if (typeof value === "string" && value) query.set(key, value);
  }
  const queryString = query.toString();
  const validDealerId = /^[1-9][0-9]*$/.test(dealerId);
  const details = useQuery({
    queryKey: ["productInsights", "dealer-page-product-filters", queryString],
    queryFn: ({ signal }) => fetchDealerDetails(queryString, signal),
    enabled: validDealerId,
  });
  const from = query.get("from");
  const to = query.get("to");
  const dateLabel = from || to ? `${from || "Start"} to ${to || "Today"}` : "All time";
  const rows = details.data ?? [];

  return (
    <main className="min-h-screen bg-gray-50 px-4 py-6 sm:px-6" style={{ fontFamily: "'DM Sans','Helvetica Neue',sans-serif" }}>
      <div className="mx-auto flex max-w-[1500px] flex-col gap-4">
        <Link href={REPORT_PATH} className="inline-flex w-fit items-center gap-1.5 text-sm font-semibold text-[#00494B] hover:underline">
          <ArrowLeft size={16} aria-hidden="true" /> Product Insights
        </Link>
        <header>
          <h1 className="text-2xl font-bold tracking-tight text-gray-900">{rows[0]?.dealer ?? "Dealer product details"}</h1>
          <p className="mt-1 text-sm text-gray-600">
            {dateLabel}{rows.length === 1 ? ` · ${rows[0].region} · SM: ${rows[0].sm}` : ""}
          </p>
        </header>
        {!validDealerId ? (
          <p role="alert" className="rounded-xl border border-gray-200 bg-white p-4 text-sm text-gray-600">Invalid dealer link.</p>
        ) : details.isPending ? (
          <p role="status" className="rounded-xl border border-gray-200 bg-white p-4 text-sm text-gray-600">Loading dealer details…</p>
        ) : details.isError ? (
          <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-gray-200 bg-white p-4 text-sm text-gray-700">
            <span>{details.error.message}</span>
            <button type="button" onClick={() => void details.refetch()} className="font-semibold text-[#00494B] hover:underline">Try again</button>
          </div>
        ) : rows.length ? (
          rows.map((row, index) => <DealerProductDetails key={row.key} row={row} id={`dealer-products-${index}`} />)
        ) : (
          <p className="rounded-xl border border-gray-200 bg-white p-4 text-sm text-gray-600">No matching orders or product activity for these filters and dates.</p>
        )}
      </div>
    </main>
  );
}
