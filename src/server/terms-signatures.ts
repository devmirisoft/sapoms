import type { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import type { AuthActor } from "@/server/auth/session";
import { AdminRouteError } from "@/server/admin/admin-route-error";
import { createAuditLog } from "@/server/audit/audit-log";
import { AUDIT_ACTION, AUDIT_ENTITY } from "@/lib/auditActions";
import { isAdminLike, isStaffLike } from "@/server/auth/sales-scope";
import { fillDealerFields, getAllSignBlocks, getDealerTerms, isTermsUpdatedSinceAccepted } from "@/server/terms-content";
import { DATE_PLACEHOLDER, fillPlaceholders, formatAgreementDate, type SignatureView, type TermsBlock } from "@/components/terms/TermsDocument";

// Who signs a slot, read from its label: "Dealer signature" -> the dealer, "Sales person's signature" ->
// staff assigned to the dealer, anything else (e.g. "Authorized Signatory") -> an admin.
export function slotSigner(slot: string): "DEALER" | "SALES" | "ADMIN" {
  return /dealer/i.test(slot) ? "DEALER" : /sales/i.test(slot) ? "SALES" : "ADMIN";
}

function signatureSlots(blocks: TermsBlock[]) {
  const labels = blocks.filter((block) => block.type === "sign").flatMap((block) => block.text.split("\n"));
  return [...new Set(labels.map((label) => label.trim()).filter(Boolean))];
}

async function isAssignedStaff(actor: AuthActor, dealerId: bigint) {
  if (!isStaffLike(actor) || !actor.staffId) return false;
  const assignments = await prisma.dealerStaffAssignment.count({ where: { staffId: actor.staffId, dealerId, active: true, removedAt: null } });
  return assignments > 0;
}

// Admins see every agreement; staff only those of dealers assigned to them.
export async function canViewAgreement(actor: AuthActor, dealerId: bigint) {
  return isAdminLike(actor) || isAssignedStaff(actor, dealerId);
}

async function canSignSlot(actor: AuthActor, dealerId: bigint, slot: string) {
  const signer = slotSigner(slot);
  if (signer === "DEALER") return actor.role === "DEALER" && actor.dealerId === dealerId;
  if (signer === "SALES") return isAssignedStaff(actor, dealerId);
  return actor.role === "ADMIN";
}

// The newest signature per slot, ignoring any made before the document's last edit.
async function currentSignatures(dealerId: bigint, documentUpdatedAt: Date | null) {
  const rows = await prisma.termsSignature.findMany({
    where: { dealerId, ...(documentUpdatedAt ? { signedAt: { gt: documentUpdatedAt } } : {}) },
    orderBy: { signedAt: "desc" },
    select: { slot: true, image: true, signerName: true, signedAt: true },
  });
  const latest: Record<string, SignatureView> = {};
  for (const row of rows) latest[row.slot] ??= { image: row.image, signerName: row.signerName, signedAt: row.signedAt.toISOString() };
  return latest;
}

// Which of these dealers, all of whom accepted, still have a dealer slot to sign on their current document.
// ponytail: matches labels as saved, so a placeholder inside a signature label always reads as unsigned.
export async function dealersMissingSignature(dealerIds: bigint[]): Promise<Set<bigint>> {
  const [documentOf, signed] = await Promise.all([
    getAllSignBlocks(),
    prisma.termsSignature.groupBy({ by: ["dealerId", "slot"], _max: { signedAt: true } }),
  ]);
  const latest = new Map(signed.map((row) => [`${row.dealerId}:${row.slot}`, row._max.signedAt]));
  return new Set(dealerIds.filter((dealerId) => {
    const { blocks, updatedAt } = documentOf(dealerId);
    return signatureSlots(blocks).some((slot) => {
      if (slotSigner(slot) !== "DEALER") return false;
      const signedAt = latest.get(`${dealerId}:${slot}`);
      return !signedAt || Boolean(updatedAt && signedAt <= updatedAt);
    });
  }));
}

// The day the dealer signed, or null while they still have to. A document with no dealer slot
// counts as signed when it was accepted, unless it changed since.
function agreementDate(dealerSlots: string[], signatures: Record<string, SignatureView>, acceptedAt: Date | null, updatedAt: Date | null) {
  if (dealerSlots.length) {
    return dealerSlots.every((slot) => signatures[slot]) ? new Date(signatures[dealerSlots[0]].signedAt) : null;
  }
  return acceptedAt && !isTermsUpdatedSinceAccepted(updatedAt, acceptedAt) ? acceptedAt : null;
}

// A dealer's document as `actor` sees it: dealer values and date filled in, current signatures,
// and the unsigned slots `actor` may sign.
export async function agreementView(actor: AuthActor, dealerId: bigint) {
  const terms = await getDealerTerms(dealerId);
  const [filled, signed, profile] = await Promise.all([
    fillDealerFields(terms.blocks, dealerId),
    currentSignatures(dealerId, terms.updatedAt),
    prisma.dealerProfile.findUnique({ where: { id: dealerId }, select: { termsAcceptedAt: true } }),
  ]);
  // A dealer signs by accepting, so without an acceptance their older signatures were reset and don't count.
  const signatures = profile?.termsAcceptedAt
    ? signed
    : Object.fromEntries(Object.entries(signed).filter(([slot]) => slotSigner(slot) !== "DEALER"));
  const dealerSlots = signatureSlots(filled).filter((slot) => slotSigner(slot) === "DEALER");
  const signedOn = agreementDate(dealerSlots, signatures, profile?.termsAcceptedAt ?? null, terms.updatedAt);
  // The dealer is about to sign, so they see today; to anyone else today would look like a signing date.
  const date = signedOn || actor.role === "DEALER" ? formatAgreementDate(signedOn ?? new Date()) : "Not signed yet";
  const blocks = fillPlaceholders(filled, { [DATE_PLACEHOLDER]: date });
  const open = signatureSlots(blocks).filter((slot) => !signatures[slot]);
  const allowed = await Promise.all(open.map((slot) => canSignSlot(actor, dealerId, slot)));
  return { blocks, signatures, signable: open.filter((_, i) => allowed[i]), updatedAt: terms.updatedAt };
}

// Makes dealers accept and sign their current document again. The signature rows stay as the record of
// what was signed; clearing the acceptance is what stops them counting (see agreementView).
// `confirmation` is the dealer's email for one dealer, or CONFIRM for several.
export async function resetDealerSignatures(actor: AuthActor, ids: bigint[], confirmation: string) {
  const dealerIds = [...new Set(ids)];
  if (!dealerIds.length) throw new AdminRouteError("INVALID_REQUEST", "Select at least one dealer");

  return prisma.$transaction(async (tx) => {
    const dealers = await tx.dealerProfile.findMany({
      where: { id: { in: dealerIds }, deletedAt: null, termsAcceptedAt: { not: null } },
      select: { id: true, termsAcceptedAt: true, user: { select: { email: true } } },
    });
    if (dealers.length !== dealerIds.length) {
      throw new AdminRouteError("CONFLICT", "Some of these dealers have no accepted agreement to reset. Refresh the page and try again.");
    }
    if (dealers.length === 1) {
      if (confirmation.trim().toLowerCase() !== dealers[0].user.email.trim().toLowerCase()) {
        throw new AdminRouteError("INVALID_REQUEST", "The email doesn't match this dealer");
      }
    } else if (confirmation !== "CONFIRM") {
      throw new AdminRouteError("INVALID_REQUEST", "Type CONFIRM in capitals to reset more than one dealer");
    }

    await tx.dealerProfile.updateMany({ where: { id: { in: dealerIds } }, data: { termsAcceptedAt: null } });
    // The acceptance dates survive only here. Split up because the audit log keeps 50 entries per list.
    for (let i = 0; i < dealers.length; i += 50) {
      await createAuditLog({
        tx,
        actor,
        eventType: "DEALER_SIGNATURES_RESET",
        action: AUDIT_ACTION.UPDATE,
        entity: AUDIT_ENTITY.DEALER,
        entityId: dealers.length === 1 ? dealers[0].id : null,
        oldValues: { accepted: dealers.slice(i, i + 50).map((dealer) => ({ dealerId: dealer.id, termsAcceptedAt: dealer.termsAcceptedAt })) },
      });
    }
    return dealers.length;
  });
}

// signature_pad's PNG export. The cap stops a scripted client from storing megabytes per row.
const SIGNATURE_PREFIX = "data:image/png;base64,";
export function parseSignatureImage(input: unknown): string | null {
  if (typeof input !== "string" || input.length > 300_000 || !input.startsWith(SIGNATURE_PREFIX)) return null;
  return /^[A-Za-z0-9+/]+=*$/.test(input.slice(SIGNATURE_PREFIX.length)) ? input : null;
}

export async function recordSignatures(
  db: Pick<Prisma.TransactionClient, "termsSignature">,
  { actor, dealerId, slots, image, document, ip }: { actor: AuthActor; dealerId: bigint; slots: string[]; image: string; document: TermsBlock[]; ip: string | null },
) {
  await db.termsSignature.createMany({
    data: slots.map((slot) => ({
      dealerId,
      slot,
      signerUserId: actor.userId,
      signerRole: actor.role,
      signerName: actor.displayName,
      image,
      document,
      ip,
    })),
  });
}
