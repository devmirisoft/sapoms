import assert from 'node:assert/strict';
import test from 'node:test';
import { createJiti } from 'jiti';

const { parseTemporaryBillItems, parseTemporaryBillPdfList, parseTemporaryBillFinalization } =
  await createJiti(import.meta.url).import('./temporaryBill.ts');

test('temporary bill product lines use a positive whole pack count for each distinct variant', () => {
  assert.deepEqual(parseTemporaryBillItems([{ variantId: '4', quantityPacks: 2 }]),
    [{ variantId: 4n, quantityPacks: 2 }]);
  for (const invalid of [0, -3, 1.5, '2', 2_147_483_648]) {
    assert.throws(() => parseTemporaryBillItems([{ variantId: '4', quantityPacks: invalid }]), /whole-pack/);
  }
  assert.throws(() => parseTemporaryBillItems([]), /product lines/);
  assert.throws(() => parseTemporaryBillItems([{ variantId: '04', quantityPacks: 2 }]), /valid product/);
  assert.throws(() => parseTemporaryBillItems(Array(2).fill({ variantId: '4', quantityPacks: 2 })), /only once/);
});

test('temporary bills require one to ten invoice PDFs', () => {
  assert.equal(parseTemporaryBillPdfList([{ name: 'bill.pdf' }]).length, 1);
  for (const value of [undefined, [], Array(11).fill({ name: 'bill.pdf' })]) {
    assert.throws(() => parseTemporaryBillPdfList(value), /invoice PDFs/);
  }
});

test('temporary bill finalization requires a number, actual invoice date, and exact positive amount', () => {
  const body = { billNumber: ' INV-5 ', billDate: '2024-02-29', billAmount: '101.09' };
  assert.deepEqual(parseTemporaryBillFinalization(body),
    { billNumber: 'INV-5', billDate: new Date('2024-02-29T00:00:00.000Z'), billAmountPaise: 10109n });
  assert.throws(() => parseTemporaryBillFinalization({ ...body, billNumber: ' ' }), /invoice number/);
  assert.throws(() => parseTemporaryBillFinalization({ ...body, billDate: '2025-02-29' }), /invoice date/);
  for (const invalid of ['0.00', '-2', '1.234', '1e3', 'Infinity']) {
    assert.throws(() => parseTemporaryBillFinalization({ ...body, billAmount: invalid }), /invoice total/i);
  }
});
