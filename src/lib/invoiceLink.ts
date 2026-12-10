export type InvoiceMode = "shipments" | "order" | "standalone";

export function invoiceLink(
  mode: InvoiceMode,
  orderNumber: string,
  shipments: { orderId: string; id: string }[],
) {
  if (mode === "standalone") return { standalone: true };
  if (mode === "order") {
    return orderNumber
      ? { withoutDispatch: true, orderNumbers: [orderNumber], shipmentIds: [] }
      : null;
  }
  return shipments.length > 0
    ? { orderNumbers: Array.from(new Set(shipments.map(({ orderId }) => orderId))), shipmentIds: shipments.map(({ id }) => id) }
    : null;
}
