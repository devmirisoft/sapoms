export type TemporaryBillItem = {
  variantId: string;
  productName: string;
  catalogueNumber: string;
  packSize: number;
  quantityPacks: number;
};

export type TemporaryBillProduct = Omit<TemporaryBillItem, "quantityPacks"> & { sku: string | null };

export function temporaryBillError(message: string, status = 400) {
  return Object.assign(new Error(message), { status });
}

export function parseTemporaryBillItems(value: unknown) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 200) {
    throw temporaryBillError("Add between 1 and 200 product lines.");
  }
  const selected = new Set<string>();
  return value.map((line: unknown) => {
    const { variantId, quantityPacks } = (line ?? {}) as Partial<TemporaryBillItem>;
    if (typeof variantId !== "string" || !/^[1-9]\d{0,17}$/.test(variantId)) {
      throw temporaryBillError("Select a valid product variant.");
    }
    if (typeof quantityPacks !== "number" || !Number.isInteger(quantityPacks) || quantityPacks < 1 || quantityPacks > 2_147_483_647) {
      throw temporaryBillError("Enter a positive whole-pack quantity for each product.");
    }
    if (selected.has(variantId)) throw temporaryBillError("Each variant can appear only once.");
    selected.add(variantId);
    return { variantId: BigInt(variantId), quantityPacks };
  });
}

export function parseTemporaryBillPdfList(value: unknown) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 10) {
    throw temporaryBillError("Attach between 1 and 10 invoice PDFs.");
  }
  return value;
}

export function parseTemporaryBillFinalization(body: Record<string, unknown>) {
  const billNumber = typeof body.billNumber === "string" ? body.billNumber.trim() : "";
  if (!billNumber || billNumber.length > 60) throw temporaryBillError("Enter an invoice number of up to 60 characters.");

  const date = typeof body.billDate === "string" ? body.billDate : "";
  const billDate = new Date(date + "T00:00:00.000Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(+billDate) || billDate.toISOString().slice(0, 10) !== date || date.startsWith("0000")) {
    throw temporaryBillError("Enter a valid invoice date.");
  }

  const total = typeof body.billAmount === "string" ? body.billAmount.trim() : "";
  if (!/^\d{1,13}(\.\d{1,2})?$/.test(total)) {
    throw temporaryBillError("Enter the invoice total in rupees with up to two decimal places.");
  }
  const [rupees, fraction = ""] = total.split(".");
  const billAmountPaise = BigInt(rupees) * BigInt(100) + BigInt(fraction.padEnd(2, "0"));
  if (billAmountPaise === BigInt(0)) throw temporaryBillError("The invoice total must be greater than zero.");

  return { billNumber, billDate, billAmountPaise };
}
