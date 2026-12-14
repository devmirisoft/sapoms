export type OrderApprovalRemark = {
  label: string;
  reviewer?: string;
  note: string;
};

type OrderReview = {
  rsmNote?: string | null;
  rsmReviewedByName?: string | null;
  rsmApprovalStatus?: string | null;
  acceptanceNote?: string | null;
  acceptanceReviewedByName?: string | null;
  acceptanceStatus?: string | null;
};

type DiscountReview = {
  id: bigint;
  rsmNote: string | null;
  rsmApprovalStatus: string;
  rsmReviewedByUserId: bigint | null;
  rsmReviewedByName: string | null;
  rsmReviewedAt: Date | null;
  nsmNote: string | null;
  nsmApprovalStatus: string | null;
  nsmReviewedByUserId: bigint | null;
  nsmReviewedByName: string | null;
  nsmReviewedAt: Date | null;
  adminNote: string | null;
  status: string;
  reviewedBy: { adminProfile: { displayName: string } | null } | null;
};

export function collectOrderApprovalRemarks(order: OrderReview, requests: readonly DiscountReview[]) {
  const remarks: OrderApprovalRemark[] = [];
  const add = (stage: string, decision: string | null | undefined, value: string | null | undefined, name?: string | null) => {
    const note = value?.trim();
    if (!note) return;
    const outcome = decision === "APPROVED" || decision === "ACCEPTED"
      ? "approved"
      : decision === "REJECTED" || decision === "DECLINED" ? "declined" : "";
    const label = outcome ? `${stage} · ${outcome}` : stage;
    remarks.push({ label, reviewer: name?.trim() || undefined, note });
  };

  const seen = new Set<bigint>();
  for (const request of requests) {
    if (seen.has(request.id)) continue;
    seen.add(request.id);
    // A covering reviewer can complete both stages with a single decision.
    const coveredBoth = request.rsmReviewedByUserId != null
      && request.rsmReviewedByUserId === request.nsmReviewedByUserId
      && request.rsmReviewedAt != null
      && request.rsmReviewedAt.getTime() === request.nsmReviewedAt?.getTime()
      && request.rsmNote === request.nsmNote
      && request.rsmApprovalStatus === request.nsmApprovalStatus;
    add(coveredBoth ? "RSM and NSM discount review" : "RSM discount review", request.rsmApprovalStatus, request.rsmNote, request.rsmReviewedByName);
    if (!coveredBoth) add("NSM discount review", request.nsmApprovalStatus, request.nsmNote, request.nsmReviewedByName);
    add("Admin discount review", request.status, request.adminNote, request.reviewedBy?.adminProfile?.displayName);
  }

  add("RSM order review", order.rsmApprovalStatus, order.rsmNote, order.rsmReviewedByName);
  add("Staff order review", order.acceptanceStatus, order.acceptanceNote, order.acceptanceReviewedByName);
  return remarks;
}

export function formatOrderRemarks(orderNote: string | null | undefined, approvals: readonly OrderApprovalRemark[] = []) {
  const note = orderNote?.trim();
  if (!approvals.length) return note ?? "";
  return [
    note === "N/A" ? "" : note,
    ...approvals.map(({ label, reviewer, note }) => `${label}${reviewer ? ` (${reviewer})` : ""}\n${note}`),
  ].filter(Boolean).join("\n\n");
}
