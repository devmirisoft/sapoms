export function invoiceLink(
  orderWithoutDispatch: string | null,
  shipments: { orderId: string; id: string }[],
) {
  if (orderWithoutDispatch !== null) {
    return orderWithoutDispatch
      ? { withoutDispatch: true, orderNumbers: [orderWithoutDispatch], shipmentIds: [] }
      : null;
  }
  return shipments.length > 0
    ? { orderNumbers: Array.from(new Set(shipments.map(({ orderId }) => orderId))), shipmentIds: shipments.map(({ id }) => id) }
    : null;
}
