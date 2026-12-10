import "server-only";

import { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import type { AuthActor } from "@/server/auth/session";
import { createLedgerInvoice, duplicateBillNumber, normalizeLedgerBill, parseLedgerBillPdfs, type LedgerBillPdf } from "@/lib/ledgerSystem";
import {
  parseTemporaryBillFinalization, parseTemporaryBillItems, parseTemporaryBillPdfList, temporaryBillError,
} from "@/lib/temporaryBill";

const withItems = { items: { orderBy: { variantId: "asc" } } } satisfies Prisma.TemporaryLedgerBillInclude;
type Draft = Prisma.TemporaryLedgerBillGetPayload<{ include: typeof withItems }>;
const productSelect = {
  id: true, sku: true, catalogueNumber: true, packSize: true, product: { select: { name: true } },
} satisfies Prisma.ProductVariantSelect;

function accountant(actor: AuthActor) {
  if (actor.role !== "ACCOUNTANT") throw temporaryBillError("Only Accountant can manage temporary bills.", 403);
}

function parseId(value: string) {
  if (!/^[1-9]\d{0,17}$/.test(value)) throw temporaryBillError("Invalid dealer or temporary bill ID.");
  return BigInt(value);
}

async function activeDealer(client: Pick<Prisma.TransactionClient, "dealerProfile">, dealerId: bigint) {
  const dealer = await client.dealerProfile.findFirst({
    where: { id: dealerId, deletedAt: null, user: { status: "ACTIVE" } }, select: { id: true },
  });
  if (!dealer) throw temporaryBillError("Dealer not found.", 404);
}

function productSnapshot(variant: Prisma.ProductVariantGetPayload<{ select: typeof productSelect }>) {
  return { variantId: variant.id, productName: variant.product.name, catalogueNumber: variant.catalogueNumber || variant.sku || "", packSize: variant.packSize || 1 };
}

function viewDraft(draft: Draft) {
  return {
    id: draft.id.toString(),
    revision: draft.revision,
    files: parseLedgerBillPdfs(draft.pdfFiles).map(({ name, publicId }) => ({ name, publicId })),
    items: draft.items.map(({ temporaryBillId: _, variantId, ...item }) => ({ ...item, variantId: variantId.toString() })),
  };
}

// The generic ledger uploader puts raw PDFs under an individual dealer's folder.
function uploadedPdfs(dealerId: bigint, value: unknown) {
  if (!Array.isArray(value)) throw temporaryBillError("Invalid invoice PDFs.");
  if (value.length === 0) return [];
  const files = parseLedgerBillPdfs(parseTemporaryBillPdfList(value));
  const cloud = process.env.CLOUDINARY_CLOUD_NAME;
  const prefix = "/"+cloud+"/raw/upload/";
  const publicIdPrefix = "sapoms/ledger-bills/" + dealerId.toString() + "/";
  for (const file of files) {
    const publicId = file.publicId;
    const suffix = publicId?.startsWith(publicIdPrefix) ? publicId.slice(publicIdPrefix.length) : "";
    let valid = false;
    try {
      const url = new URL(file.url);
      const path = url.pathname.slice(prefix.length).replace(/^v\d+\//, "");
      valid = Boolean(cloud && /^[a-zA-Z0-9_-][a-zA-Z0-9._-]*-[a-f0-9]{8}$/.test(suffix) &&
        url.origin === "https://res.cloudinary.com" && !url.username && !url.password &&
        !url.search && !url.hash && url.pathname.startsWith(prefix) && path === publicId);
    } catch {
      valid = false;
    }
    if (!valid) throw temporaryBillError("Use invoice PDFs uploaded for this dealer.");
    // Final invoice previews go through the authenticated download endpoint.
    delete file.downloadUrl;
  }
  if (files.length !== value.length) throw temporaryBillError("Invalid invoice PDFs.");
  return files;
}

function pdfsForSave(dealerId: bigint, current: unknown, body: Record<string, unknown>) {
  if (!Array.isArray(body.keepPdfIds) || body.keepPdfIds.some((id) => typeof id !== "string")) {
    throw temporaryBillError("Invalid invoice PDF selection.");
  }
  const stored = parseLedgerBillPdfs(current);
  const keep = new Set(body.keepPdfIds);
  const kept = stored.filter(({ publicId }) => keep.has(publicId));
  if (kept.length !== keep.size) throw temporaryBillError("An invoice PDF belongs to a different draft.");
  const files = [...kept, ...uploadedPdfs(dealerId, body.pdfFiles ?? [])];
  parseTemporaryBillPdfList(files);
  if (new Set(files.map(({ publicId }) => publicId)).size !== files.length) throw temporaryBillError("An invoice PDF was attached twice.");
  return files as Prisma.InputJsonValue;
}

async function itemsForSave(tx: Prisma.TransactionClient, rawItems: unknown, current: Draft["items"]) {
  const items = parseTemporaryBillItems(rawItems);
  const existing = new Map(current.map(({ temporaryBillId: _, ...item }) => [item.variantId, item]));
  const newIds = items.filter(({ variantId }) => !existing.has(variantId)).map(({ variantId }) => variantId);
  const variants = newIds.length ? await tx.productVariant.findMany({
    where: { id: { in: newIds }, active: true, product: { active: true } },
    select: productSelect,
  }) : [];
  const snapshots = new Map(variants.map((variant) => [variant.id, productSnapshot(variant)]));
  return items.map(({ variantId, quantityPacks }) => {
    const product = existing.get(variantId) ?? snapshots.get(variantId);
    if (!product) throw temporaryBillError("A selected product is no longer available. Choose another variant.");
    return { ...product, quantityPacks };
  });
}

export async function searchTemporaryBillProducts(actor: AuthActor, rawDealerId: string, query: string) {
  accountant(actor);
  await activeDealer(prisma, parseId(rawDealerId));
  const term = query.trim().slice(0, 100);
  if (term.length < 2) return [];
  const match = { contains: term, mode: "insensitive" as const };
  const variants = await prisma.productVariant.findMany({
    where: {
      active: true,
      product: { active: true },
      OR: [{ catalogueNumber: match }, { sku: match }, { product: { name: match } }],
    },
    select: productSelect,
    orderBy: [{ product: { name: "asc" } }, { catalogueNumber: "asc" }, { id: "asc" }],
    take: 25,
  });
  return variants.map((variant) => ({ ...productSnapshot(variant), variantId: variant.id.toString(), sku: variant.sku }));
}

export async function listTemporaryBills(actor: AuthActor, rawDealerId: string) {
  accountant(actor);
  const dealerId = parseId(rawDealerId);
  await activeDealer(prisma, dealerId);
  const drafts = await prisma.temporaryLedgerBill.findMany({
    where: { dealerId, ledgerBillId: null }, include: withItems, orderBy: { updatedAt: "desc" },
  });
  return drafts.map(viewDraft);
}

export async function createTemporaryBill(actor: AuthActor, rawDealerId: string, body: Record<string, unknown>) {
  accountant(actor);
  const dealerId = parseId(rawDealerId);
  const requestKey = typeof body.requestKey === "string" ? body.requestKey.toLowerCase() : "";
  if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requestKey)) throw temporaryBillError("A valid request reference is required.");
  const where = { dealerId_requestKey: { dealerId, requestKey } };
  await activeDealer(prisma, dealerId);
  const existing = await prisma.temporaryLedgerBill.findUnique({ where, include: withItems });
  if (existing) return viewDraft(existing);

  try {
    return viewDraft(await prisma.$transaction(async (tx) => {
      const pdfFiles = pdfsForSave(dealerId, [], body);
      const items = await itemsForSave(tx, body.items, []);
      return tx.temporaryLedgerBill.create({ data: { dealerId, requestKey, pdfFiles, items: { create: items } }, include: withItems });
    }));
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const replay = await prisma.temporaryLedgerBill.findUnique({ where, include: withItems });
      if (replay) return viewDraft(replay);
    }
    throw error;
  }
}

async function lockDraft(tx: Prisma.TransactionClient, dealerId: bigint, draftId: bigint) {
  await activeDealer(tx, dealerId);
  const rows = await tx.$queryRaw<{ id: bigint }[]>`
    SELECT id FROM temporary_ledger_bills WHERE id = ${draftId} AND dealer_id = ${dealerId} FOR UPDATE
  `;
  if (!rows.length) throw temporaryBillError("Temporary bill not found.", 404);
  return tx.temporaryLedgerBill.findUniqueOrThrow({ where: { id: draftId }, include: withItems });
}

function checkRevision(draft: Draft, revision: unknown) {
  if (revision !== draft.revision) throw temporaryBillError("This temporary bill changed. Reopen it for the latest version.", 409);
}

export async function editTemporaryBill(actor: AuthActor, rawDealerId: string, rawDraftId: string, body: Record<string, unknown>) {
  accountant(actor);
  const dealerId = parseId(rawDealerId);
  const id = parseId(rawDraftId);
  return prisma.$transaction(async (tx) => {
    const draft = await lockDraft(tx, dealerId, id);
    if (draft.ledgerBillId) throw temporaryBillError("This bill has already been finalized.", 409);
    checkRevision(draft, body.revision);
    const pdfFiles = pdfsForSave(dealerId, draft.pdfFiles, body);
    const items = await itemsForSave(tx, body.items, draft.items);
    await tx.temporaryLedgerBillItem.deleteMany({ where: { temporaryBillId: id } });
    const updated = await tx.temporaryLedgerBill.update({
      where: { id }, data: { pdfFiles, revision: { increment: 1 }, items: { create: items } }, include: withItems,
    });
    return viewDraft(updated);
  });
}

export async function finalizeTemporaryBill(actor: AuthActor, rawDealerId: string, rawDraftId: string, body: Record<string, unknown>) {
  accountant(actor);
  const dealerId = parseId(rawDealerId);
  const id = parseId(rawDraftId);
  try {
    return await prisma.$transaction(async (tx) => {
      const draft = await lockDraft(tx, dealerId, id);
      if (draft.ledgerBillId) {
        const bill = await tx.ledgerBill.findUniqueOrThrow({ where: { id: draft.ledgerBillId } });
        return normalizeLedgerBill({ ...bill, temporaryBill: draft }, new Map());
      }
      checkRevision(draft, body.revision);
      if (draft.items.length === 0) throw temporaryBillError("Add a product before finalizing.");
      const files = parseLedgerBillPdfs(draft.pdfFiles);
      parseTemporaryBillPdfList(files);
      const fields = parseTemporaryBillFinalization(body);
      const bill = await createLedgerInvoice(tx, actor, {
        ...fields, dealerId, orderNumber: "", isStandalone: true, gstPercent: 18,
        pdfFiles: draft.pdfFiles as Prisma.InputJsonValue,
        pdfName: files.map(({ name }) => name).join(", ").slice(0, 255),
        pdfUrl: files[0].url.slice(0, 4000),
      }, id);
      await tx.temporaryLedgerBill.update({ where: { id }, data: { ledgerBillId: bill.id } });
      return normalizeLedgerBill({ ...bill, temporaryBill: draft }, new Map());
    });
  } catch (error) {
    throw duplicateBillNumber(error);
  }
}

export async function getTemporaryBillPdf(actor: AuthActor, rawDealerId: string, rawDraftId: string, index: number): Promise<LedgerBillPdf> {
  accountant(actor);
  const dealerId = parseId(rawDealerId);
  await activeDealer(prisma, dealerId);
  const draft = await prisma.temporaryLedgerBill.findFirst({
    where: { id: parseId(rawDraftId), dealerId, ledgerBillId: null }, select: { pdfFiles: true },
  });
  const file = parseLedgerBillPdfs(draft?.pdfFiles)[index];
  if (!file) throw temporaryBillError("Temporary bill PDF not found.", 404);
  return file;
}
