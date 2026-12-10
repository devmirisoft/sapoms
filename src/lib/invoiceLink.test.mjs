import assert from 'node:assert/strict';
import test from 'node:test';
import { createJiti } from 'jiti';

const { invoiceLink } = await createJiti(import.meta.url).import('./invoiceLink.ts');

test('a bill without dispatch submits one order and no shipments', () => {
  assert.equal(invoiceLink('order', '', []), null);
  assert.deepEqual(invoiceLink('order', 'OM/26-27/DMS-1', []), {
    withoutDispatch: true,
    orderNumbers: ['OM/26-27/DMS-1'],
    shipmentIds: [],
  });
});

test('a standalone invoice sends no order or shipment links', () => {
  assert.deepEqual(invoiceLink('standalone', 'previous order', [{ id: '1', orderId: '9' }]), { standalone: true });
});

test('shipment billing requires a shipment and groups shipments by order', () => {
  assert.equal(invoiceLink('shipments', '', []), null);
  assert.deepEqual(invoiceLink('shipments', '', [{ id: '1', orderId: '9' }, { id: '2', orderId: '9' }]), {
    orderNumbers: ['9'],
    shipmentIds: ['1', '2'],
  });
});
