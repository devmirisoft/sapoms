"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { showToast } from "@/components/ui/toast";

type PaymentFields = { amount: number; paymentDate: string; mode: string; reference: string };
type Correction = {
  id: string;
  status: "PENDING" | "APPROVED" | "REJECTED";
  dealerId: string;
  dealerName: string;
  walletBalance: number;
  bill: { billNumber: string; orderLabel: string; billDate: string; billAmount: number; paidAmount: number } | null; // null: a wallet payment
  old: PaymentFields;
  next: PaymentFields;
  reason: string;
  requestedBy: string;
  requestedAt: string;
  reviewedBy: string;
  reviewedAt: string;
  reviewNote: string;
};

const API = "/api/admin/payment-corrections";
const rupees = (value: number) => `Rs. ${value.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const day = (value: string) => (value ? value.slice(0, 10).split("-").reverse().join("/") : "-");
const FIELDS: Array<[keyof PaymentFields, string, (value: PaymentFields[keyof PaymentFields]) => string]> = [
  ["amount", "Amount", (value) => rupees(Number(value))],
  ["paymentDate", "Date", (value) => day(String(value))],
  ["mode", "Mode", (value) => String(value) || "-"],
  ["reference", "Reference", (value) => String(value) || "-"],
];

export default function PaymentCorrectionsPage() {
  const [view, setView] = useState<"pending" | "history">("pending");
  const [rows, setRows] = useState<Correction[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch(`${API}?view=${view}`, { credentials: "include", cache: "no-store" });
      const json = await response.json().catch(() => null);
      if (!response.ok || !json?.success) throw new Error(json?.message ?? "Failed to load corrections");
      setRows(json.data as Correction[]);
    } catch (error) {
      showToast("error", error instanceof Error ? error.message : "Failed to load corrections");
    } finally {
      setLoading(false);
    }
  }, [view]);

  useEffect(() => {
    void load();
  }, [load]);

  const review = async (row: Correction, action: "approve" | "reject") => {
    let note: string | null = "";
    if (action === "approve") {
      if (!window.confirm(`Apply this correction to ${row.dealerName}'s ledger? The payment becomes ${rupees(row.next.amount)}.`)) return;
    } else {
      note = window.prompt("Reason for rejecting (the accountant sees this)");
      if (!note?.trim()) return;
    }
    setBusyId(row.id);
    try {
      const response = await fetch(API, {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: row.id, action, note }),
      });
      const json = await response.json().catch(() => null);
      if (!response.ok || !json?.success) throw new Error(json?.message ?? "Request failed");
      const applied = row.bill ? `Invoice paid amount is now ${rupees(json.billPaid)}` : `Wallet balance is now ${rupees(json.walletBalance)}`;
      showToast("success", action === "approve" ? `Applied. ${applied}.` : "Correction rejected.");
      await load();
    } catch (error) {
      showToast("error", error instanceof Error ? error.message : "Request failed");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="min-h-screen bg-[#f4f6fa] px-4 py-7 text-[#344155]">
      <div className="mx-auto w-full max-w-4xl">
        <h1 className="text-lg font-semibold text-gray-900">Payment Corrections</h1>
        <p className="mt-1 text-sm text-gray-500">
          Fixes the accountant asked for on payments already entered. Approving updates the invoice&apos;s paid amount, or the advance dealer&apos;s wallet.
        </p>

        <div className="mt-5 inline-flex rounded-lg border border-gray-200 bg-white p-1 text-sm">
          {(["pending", "history"] as const).map((key) => (
            <button
              key={key}
              type="button"
              onClick={() => setView(key)}
              className={`rounded-md px-4 py-1.5 font-medium ${view === key ? "bg-brand-600 text-white" : "text-gray-600 hover:bg-gray-50"}`}
            >
              {key === "pending" ? "Pending" : "History"}
            </button>
          ))}
        </div>

        <div className="mt-4 space-y-4">
          {loading && <div className="rounded-xl border border-gray-200 bg-white px-5 py-8 text-center text-sm text-gray-400">Loading…</div>}
          {!loading && rows.length === 0 && (
            <div className="rounded-xl border border-gray-200 bg-white px-5 py-8 text-center text-sm text-gray-400">
              {view === "pending" ? "No corrections waiting for approval." : "No reviewed corrections yet."}
            </div>
          )}
          {!loading && rows.map((row) => (
            <div key={row.id} className="rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <Link href={`/dashboard/admin/dealer/${row.dealerId}/ledger`} className="font-semibold text-gray-900 hover:text-brand-600">
                    {row.dealerName}
                  </Link>
                  <div className="text-xs text-gray-500">
                    {row.bill
                      ? <>Invoice {row.bill.billNumber ? `#${row.bill.billNumber}` : row.bill.orderLabel || "-"} · {day(row.bill.billDate)} · {rupees(row.bill.billAmount)} · paid {rupees(row.bill.paidAmount)}</>
                      : <>Wallet payment · balance {rupees(row.walletBalance)}{row.status === "PENDING" && `, ${rupees(row.walletBalance + row.next.amount - row.old.amount)} after approval`}</>}
                  </div>
                </div>
                {row.status !== "PENDING" && (
                  <span className={`rounded-full px-2.5 py-1 text-xs font-semibold ${row.status === "APPROVED" ? "bg-emerald-50 text-emerald-700" : "bg-red-50 text-red-700"}`}>
                    {row.status === "APPROVED" ? "Approved" : "Rejected"}{row.reviewedBy ? ` by ${row.reviewedBy}` : ""} · {day(row.reviewedAt)}
                  </span>
                )}
              </div>

              <table className="mt-4 w-full text-sm">
                <thead>
                  <tr className="text-left text-[11px] font-bold uppercase tracking-wider text-gray-400">
                    <th className="py-1.5 pr-4 font-bold"></th>
                    <th className="py-1.5 pr-4 font-bold">Entered</th>
                    <th className="py-1.5 font-bold">Correct</th>
                  </tr>
                </thead>
                <tbody>
                  {FIELDS.map(([key, label, show]) => {
                    const changed = row.old[key] !== row.next[key];
                    return (
                      <tr key={key} className="border-t border-gray-100">
                        <td className="py-1.5 pr-4 text-xs font-semibold text-gray-500">{label}</td>
                        <td className={`py-1.5 pr-4 ${changed ? "text-red-600 line-through" : "text-gray-700"}`}>{show(row.old[key])}</td>
                        <td className={`py-1.5 ${changed ? "font-semibold text-emerald-700" : "text-gray-700"}`}>{show(row.next[key])}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>

              <div className="mt-3 text-sm text-gray-700"><span className="font-semibold">Reason:</span> {row.reason}</div>
              {row.reviewNote && <div className="mt-1 text-sm text-gray-700"><span className="font-semibold">Admin note:</span> {row.reviewNote}</div>}
              <div className="mt-1 text-xs text-gray-400">Requested by {row.requestedBy} on {day(row.requestedAt)}</div>

              {row.status === "PENDING" && (
                <div className="mt-4 flex justify-end gap-2">
                  <button
                    type="button"
                    disabled={busyId === row.id}
                    onClick={() => void review(row, "reject")}
                    className="rounded-lg border border-gray-200 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60"
                  >
                    Reject
                  </button>
                  <button
                    type="button"
                    disabled={busyId === row.id}
                    onClick={() => void review(row, "approve")}
                    className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
                  >
                    Approve
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
