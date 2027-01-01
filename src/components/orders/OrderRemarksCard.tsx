import type { ReactNode } from "react";
import { CircleCheck, CircleX, Mail, MessageSquareText, ShieldCheck, ShieldX, UserRound } from "lucide-react";
import { nameWithRole, type OrderApprovalRemark } from "@/lib/orderRemarks";

const OUTCOMES = {
  approved: { tile: "bg-green-50 text-green-600", badge: "bg-green-50 text-green-700", Icon: ShieldCheck, BadgeIcon: CircleCheck },
  declined: { tile: "bg-red-50 text-red-600", badge: "bg-red-50 text-red-700", Icon: ShieldX, BadgeIcon: CircleX },
};

function RemarkRow({ tile, icon, heading, note }: { tile: string; icon: ReactNode; heading: ReactNode; note: string }) {
  return (
    <li className="flex gap-3.5 py-4">
      <span aria-hidden className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl ${tile}`}>{icon}</span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[14px] leading-6">{heading}</div>
        <p className="mt-0.5 whitespace-pre-wrap break-words text-[13px] leading-6 text-slate-600">{note}</p>
      </div>
    </li>
  );
}

export default function OrderRemarksCard({ note, dealerName, approvals = [] }: {
  note: string;
  dealerName?: string;
  approvals?: OrderApprovalRemark[];
}) {
  const dealerNote = note.trim() === "N/A" ? "" : note.trim();
  if (!dealerNote && !approvals.length) return null;
  const dealer = dealerName?.trim();

  return (
    <section className="overflow-hidden rounded-2xl border border-indigo-100 bg-white shadow-sm shadow-indigo-100">
      <div className="relative flex items-center gap-3.5 bg-indigo-50/70 px-5 py-4">
        <svg aria-hidden viewBox="0 0 220 72" preserveAspectRatio="none" className="absolute inset-y-0 right-0 h-full w-44 text-indigo-100">
          <path d="M0 72C50 35 100 75 150 25C165 8 175 0 185 0H220V72Z" fill="currentColor" />
        </svg>
        <span aria-hidden className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-indigo-600 text-white">
          <MessageSquareText size={19} />
        </span>
        <h2 className="relative text-[16px] font-bold text-slate-900">Order Remarks</h2>
      </div>

      <ul className="divide-y divide-indigo-100 px-5">
        {dealerNote && (
          <RemarkRow
            tile="bg-blue-50 text-blue-600"
            icon={<Mail size={19} />}
            note={dealerNote}
            heading={(
              <>
                {dealer && <span className="min-w-0 break-words font-bold text-slate-900">{dealer}</span>}
                <span className="rounded-lg bg-blue-50 px-2 text-[13px] font-medium text-blue-600">(Dealer)</span>
              </>
            )}
          />
        )}
        {approvals.map((approval, index) => {
          // Labels read "Order review · approved"; the outcome is missing while a stage is undecided.
          const [stage, outcome] = approval.label.split(" · ");
          const style = OUTCOMES[outcome as keyof typeof OUTCOMES];
          const Icon = style?.Icon ?? UserRound;
          const fullName = nameWithRole(approval.reviewer, approval.role);
          const bracket = fullName.indexOf(" (");
          const name = bracket < 0 ? fullName : fullName.slice(0, bracket);
          return (
            <RemarkRow
              key={index}
              tile={style?.tile ?? "bg-slate-100 text-slate-500"}
              icon={<Icon size={19} />}
              note={approval.note}
              heading={(
                <>
                  <span className="min-w-0 break-words">
                    <span className="font-bold text-slate-900">{name}</span>
                    <span className="text-slate-600">{fullName.slice(name.length)}</span>
                  </span>
                  {style && (
                    <span className={`inline-flex items-center gap-1.5 rounded-full px-3 text-[12.5px] font-semibold ${style.badge}`}>
                      <style.BadgeIcon aria-hidden size={14} />
                      {stage === "Discount review" ? `Discount ${outcome}` : outcome === "approved" ? "Approved" : "Declined"}
                    </span>
                  )}
                </>
              )}
            />
          );
        })}
      </ul>
    </section>
  );
}
