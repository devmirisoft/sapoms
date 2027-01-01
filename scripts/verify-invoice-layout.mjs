/*
 * Draws the order PDF from sample orders and asserts what lands on the paper:
 * the right layout, every product once, one TOTAL row, page numbers, nothing
 * outside the page, no two texts on top of each other, totals in the right slots.
 *
 *   npm run test:invoice-layout                 # add  -- --out <folder>  to keep the PDFs
 */
import { register } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolvePath(HERE, '..');
process.env.PROJ_ROOT ??= ROOT;
register(pathToFileURL(resolvePath(HERE, 'invoice-ts-loader.mjs')).href);

// The generator is browser code; give it just enough of a browser.
globalThis.window ??= globalThis;
globalThis.localStorage ??= { getItem: () => null, setItem: () => {}, removeItem: () => {} };
globalThis.fetch = async () => ({ ok: false, json: async () => ({}) });

const { jsPDF } = await import('jspdf');
const { collectOrderApprovalRemarks, formatOrderRemarks } = await import('../src/lib/orderRemarks.ts');
const { buildInvoiceTemplateData, toWords } = await import('../src/lib/invoicegenerator.tsx');
const { renderOrderPdf, paginateRowHeights, ORDER_PDF_FONT_FILES } = await import('../src/lib/orderPdf.ts');

const assets = {
  fonts: Object.fromEntries(Object.entries(ORDER_PDF_FONT_FILES).map(([style, file]) =>
    [style, readFileSync(resolvePath(ROOT, 'public/fonts', file), 'latin1')])),
  logo: `data:image/png;base64,${readFileSync(resolvePath(ROOT, 'public/data/omsons-dms-blue-logo.png'), 'base64')}`,
};
const outArg = process.argv.indexOf('--out');
const outDir = outArg > -1 ? process.argv[outArg + 1] : null;
if (outDir) mkdirSync(outDir, { recursive: true });

// Every text jsPDF draws, with the box it covers.
let drawn = [];
jsPDF.API.events.push(['preProcessText', function record({ text: lines, x, y, options }) {
  const text = [lines].flat(2).join('');
  const width = this.getTextWidth(text);
  const left = options.align === 'center' ? x - width / 2 : options.align === 'right' ? x - width : x;
  drawn.push({ text, page: this.getCurrentPageInfo().pageNumber, left, right: left + width, y, size: this.getFontSize(), font: this.getFont().fontStyle });
}]);

let failures = 0;
const check = (ok, message) => { if (!ok) { failures += 1; console.log(`FAIL  ${message}`); } };

const makeItems = (count, extra = () => ({})) => Array.from({ length: count }, (_, i) => ({
  productId: `p${i}`, catNo: `${10 + i}/${i + 2}`,
  productName: `Beakers, Griffin, Low Form 100 mL ${i + 1}`,
  quantityPacks: (i % 5) + 1, packSize: 10, totalPieces: ((i % 5) + 1) * 10,
  unitPrice: 75 + i, grossAmount: (75 + i) * ((i % 5) + 1) * 10,
  discountAmount: 0, finalAmount: (75 + i) * ((i % 5) + 1) * 10, unit: 'Pcs.',
  // Only some items carry a note, so both branches of the cell get exercised.
  productNote: i % 3 === 0 ? `Ship in the ${i + 1}st week` : '',
  ...extra(i),
}));

const squash = (value) => String(value).replace(/\s+/g, '');

/** Renders one order and runs the checks that hold for every document. */
const render = async (name, items, overrides = {}) => {
  const gross = items.reduce((sum, item) => sum + item.grossAmount, 0);
  const data = await buildInvoiceTemplateData({
    __source: 'postgres', order_id: '54', order_date: '2026-08-26T17:35:00',
    order_amount: gross, order_discount: 0, netPayableAmount: gross, grossAmount: gross,
    Dealer_Name: 'LOTUS CORPORATION', orderdata_item_quantity: '176', mtstatus: '1',
    Dealer_Address: 'Plot No. 5, Mahalaxmi Industrial Estate-2 Nr. sikon circle, bamroli road udhna',
    Dealer_City: 'SURAT', gst: '24APLDP5530L1ZW', Dealer_Number: '9979933686',
    Dealer_Email: 'sales@lotus-corp.in', creditdays: '60', items, ...overrides,
  });
  drawn = [];
  const doc = renderOrderPdf(data, assets);
  const texts = drawn;
  const pages = doc.getNumberOfPages();
  if (outDir) writeFileSync(resolvePath(outDir, `${name.replace(/\W+/g, '-')}.pdf`), Buffer.from(doc.output('arraybuffer')));

  for (const item of texts) {
    check(item.left > 9.5 && item.right < 200.6 && item.y > 10 && item.y < 289, `${name}: "${item.text}" leaves the page margins (page ${item.page})`);
    check(!/undefined|null|NaN|Invalid date/.test(item.text), `${name}: printed "${item.text}"`);
  }
  for (let page = 1; page <= pages; page += 1) {
    const sheet = texts.filter((item) => item.page === page);
    check(sheet.length > 12, `${name}: page ${page} is blank`);
    sheet.forEach((a, index) => sheet.slice(index + 1).forEach((b) => {
      const gap = Math.min(a.size, b.size) * 0.2; // well under one line, in mm
      check(a.right <= b.left + 0.1 || b.right <= a.left + 0.1 || Math.abs(a.y - b.y) > gap,
        `${name}: "${a.text}" is printed over "${b.text}" (page ${page})`);
    }));
  }
  const all = (text) => texts.filter((item) => item.text === text);
  // Wrapped text is compared without spaces, so a line break never matters.
  const flow = squash(texts.map((item) => item.text).join(''));
  const times = (text) => flow.split(squash(text)).length - 1;

  check(all('TOTAL').length === 1, `${name}: expected one TOTAL row, got ${all('TOTAL').length}`);
  check(all('Signature & Date').length === 2, `${name}: both signature blocks belong on the document once`);
  check(all('Amount in Words').length === 1 && times(data.amountInWords) === 1, `${name}: amount in words missing`);
  check(all('NET AMOUNT').length === 1 && texts.some((item) => item.text === data.netAmount && item.font === 'bold'), `${name}: net amount missing`);
  check(all('Qty.').length === Math.max(1, new Set(all('Qty.').map((item) => item.page)).size), `${name}: table heading repeated on one page`);
  if (pages === 1) {
    check(!texts.some((item) => /^Page \d|^Continued from/.test(item.text)), `${name}: the single page carries no page number`);
  } else {
    for (let page = 1; page <= pages; page += 1) {
      check(texts.some((item) => item.page === page && item.text === `Page ${page} of ${pages}`), `${name}: page ${page} is not numbered`);
      if (page > 1) check(texts.some((item) => item.page === page && item.text === `Continued from Page ${page - 1}`), `${name}: page ${page} has no continuation note`);
    }
  }
  // Serial numbers run 1..n in order, and a row and its cells share one page.
  const serials = texts.filter((item) => item.right < 17.8 && /^\d+$/.test(item.text) && item.y > 60).map((item) => item.text);
  check(serials.join() === data.rows.map((row) => row.srNo).join(), `${name}: products missing, repeated or out of order`);
  data.rows.forEach((row) => {
    if (/\d$/.test(row.catNo)) check(times(row.catNo) >= 1, `${name}: Cat No. ${row.catNo} missing`);
  });
  return { data, pages, texts, all, times, flow };
};

// ── Layout follows real height: one page if it fits, else overview + item pages ──
const shapes = {};
for (const count of [1, 3, 10, 22, 50, 120]) shapes[count] = await render(`${count} items`, makeItems(count));
check(shapes[1].pages === 1 && shapes[3].pages === 1, 'layout: 1 and 3 items belong on a single page');
check(shapes[10].pages === 2 && shapes[22].pages <= 3, `layout: 10 and 22 items take ${shapes[10].pages} and ${shapes[22].pages} pages`);
check(shapes[120].pages > shapes[50].pages, 'layout: more items need more pages');
check(shapes[22].all('Items Details on next Page').length === 1, 'layout: the overview page points to the items');
for (const count of [1, 3, 10, 22, 50, 120]) {
  const { data, times, texts } = shapes[count];
  for (const text of ['24APLDP5530L1ZW', 'sales@lotus-corp.in', 'Net 60 days from the date of invoice.', data.docNo]) {
    check(times(text) >= 1, `${count} items: "${text}" missing`);
  }
  data.rows.forEach((row) => check(!row.productNote || texts.some((item) => item.font === 'bolditalic' && squash(row.productNote).startsWith(squash(item.text))),
    `${count} items: note "${row.productNote}" is not bold italic`));
}
// The TOTAL row never sits alone on a page.
check(JSON.stringify(paginateRowHeights([10, 10, 10], 30, 5)) === '[[0,1],[2]]', 'pagination: TOTAL must keep a product with it');
check(JSON.stringify(paginateRowHeights([10, 10, 10], 35, 5)) === '[[0,1,2]]', 'pagination: an exact fit stays on one page');

// ── Long content ────────────────────────────────────────────────────────────
const wordy = (i) => ({ productName: `Beakers, Low Form, with Spout 100 mL ${i + 1} - ABOUT THIS ITEM - Made from high quality Borosilicate 3.3 Glass. - Uniform wall thickness makes them ideal for heating liquids End${i + 1}.` });
for (const count of [3, 8, 30]) {
  const { times, pages } = await render(`${count} long descriptions`, makeItems(count, wordy));
  for (let i = 1; i <= count; i += 1) check(times(`End${i}.`) === 1, `${count} long descriptions: the end of product ${i} is cut`);
  if (count === 8) check(pages > 1, 'long descriptions: 8 tall rows must move to item pages, not shrink');
}
const monster = await render('description longer than a page', makeItems(2, (i) => ({ productName: `${'Borosilicate glass apparatus with certificate. '.repeat(120)}Last${i}.` })));
check(monster.times('Last0.') === 1 && monster.times('Last1.') === 1, 'description longer than a page: text is cut');

const address = `${'Unit 14, Third Floor, Shree Mahalaxmi Industrial Estate, Near Sikon Circle, '.repeat(5)}AddressEnd`;
for (const count of [1, 12]) {
  const { times } = await render(`${count} items long address`, makeItems(count), { Dealer_Address: address, Dealer_shipto: address, Dealer_Name: 'LOTUS SCIENTIFIC AND LABORATORY EQUIPMENT TRADING CORPORATION (INDIA) PRIVATE LIMITED' });
  check(times('AddressEnd') === 2, `${count} items long address: an address is cut`);
}
await render('no optional fields', makeItems(2), {
  Dealer_Address: undefined, Dealer_City: null, gst: undefined, Dealer_Number: null, Dealer_Email: '', creditdays: undefined, order_date: '', outstandingDate: '', Dealer_Name: '',
});

// ── Money ───────────────────────────────────────────────────────────────────
const percent = await render('percentage discount', makeItems(1, () => ({ quantityPacks: 1, totalPieces: 10, unitPrice: 100, grossAmount: 1000, discountAmount: 500, finalAmount: 500 })), {
  order_amount: 1000, grossAmount: 1000, discountAmount: 500, netPayableAmount: 500, baseDiscountPercent: 50, baseDiscountAmount: 500,
});
check(percent.all('Standard Discount (50%)').length === 1, 'percentage discount: the percentage is missing');
check(percent.all('Five Hundred Rupees Only').length === 1, 'percentage discount: wrong amount in words');
const fixed = await render('fixed discount', makeItems(1, () => ({ quantityPacks: 1, totalPieces: 10, unitPrice: 100, grossAmount: 1000, discountAmount: 250, finalAmount: 750 })), {
  order_amount: 1000, grossAmount: 1000, discountAmount: 250, netPayableAmount: 750, customDiscountAmount: 250,
});
check(fixed.all('Custom Discount').length === 1, 'fixed discount: a rupee discount must not claim a percentage');
check(fixed.data.customDiscount === '250.00' && fixed.data.netAmount === '750.00', `fixed discount: got ${fixed.data.customDiscount} / ${fixed.data.netAmount}`);
check(shapes[3].all('Standard Discount (0%)').length === 1 && shapes[3].data.totalDiscount === '0.00', 'zero discount: should read 0%');
const big = await render('crores', makeItems(3, () => ({ quantityPacks: 12345, totalPieces: 123450, unitPrice: 98765.43, grossAmount: 12192592333.5, finalAmount: 12192592333.5 })));
check(big.data.amountInWords.includes('Crore'), 'crores: amount in words');
for (const [amount, words] of [
  [146.25, 'One Hundred Forty Six Rupees and Paise Twenty Five Only'],
  [6422.5, 'Six Thousand Four Hundred Twenty Two Rupees and Paise Fifty Only'],
  [10000000, 'One Crore Rupees Only'],
  [99.999, 'One Hundred Rupees Only'],
]) check(toWords(amount) === words, `words: ${amount} reads "${toWords(amount)}"`);

// ── Remarks ─────────────────────────────────────────────────────────────────
// Existing discount requests, including reorders and covered stages, keep their review remarks.
const date = new Date('2026-08-26T11:00:00Z');
const request = {
  id: 17n, status: 'APPROVED', adminNote: 'Final discount approved',
  reviewedBy: { adminProfile: { displayName: 'Admin Reviewer' } },
  rsmNote: 'Region approved', rsmApprovalStatus: 'APPROVED', rsmReviewedByUserId: 12n,
  rsmReviewedByName: 'Regional Reviewer', rsmReviewedAt: date,
  nsmNote: 'NSM checked the quote', nsmApprovalStatus: 'APPROVED', nsmReviewedByUserId: 13n,
  nsmReviewedByName: 'National Reviewer', nsmReviewedAt: date,
};
const orderReview = {
  rsmNote: 'Order reviewed for dispatch', rsmApprovalStatus: 'ACCEPTED', rsmReviewedByName: 'Regional Reviewer',
  acceptanceNote: 'Marketing confirmed delivery', acceptanceStatus: 'ACCEPTED', acceptanceReviewedByName: 'Staff Reviewer',
};
const approvals = collectOrderApprovalRemarks(orderReview, [request, request]);
const reviewed = await render('reviewed', makeItems(3), { order_note: 'Call the customer before dispatch', approvalRemarks: approvals });
check(approvals.length === 5, 'remarks: each stored stage appears once, even if the request is linked twice');
check(reviewed.times('Call the customer before dispatch') === 1, 'remarks: the existing order note is preserved');
for (const approval of approvals) {
  check(reviewed.times(approval.note) === 1, 'remarks: PDF must include ' + approval.note);
}
for (const heading of ['LOTUS CORPORATION (Dealer)', 'Regional Reviewer (RSM)', 'National Reviewer (NSM)', 'Admin Reviewer (Admin)', 'Staff Reviewer (Staff)']) {
  check(reviewed.times(heading) >= 1, 'remarks: PDF must head the remark with ' + heading);
}
check(shapes[3].times('(Dealer)') === 0, 'remarks: an order without a note must not credit the dealer');
const coverName = 'Susheel (NSM, on behalf of unavailable RSM)';
check(formatOrderRemarks('', [{ label: 'Order review', role: 'RSM', reviewer: coverName, note: 'ok' }]) === coverName + ' · Order review\nok',
  'remarks: a covering reviewer keeps the single bracket already saved with the name');

const covered = collectOrderApprovalRemarks({}, [{
  ...request, nsmReviewedByUserId: request.rsmReviewedByUserId, nsmNote: request.rsmNote,
}]);
check(covered.length === 2 && covered[0]?.role === 'RSM and NSM', 'remarks: a covering decision appears once with both stages');

// One ordinary remark from every stage stays together on page one, in either layout.
for (const itemCount of [1, 12]) {
  const everyone = await render(`${itemCount} items remark from every stage`, makeItems(itemCount), { order_note: 'Call the customer before dispatch', approvalRemarks: approvals });
  check(everyone.times('remarks continue') === 0, `remarks: ${itemCount} items push ordinary remarks off page one`);
  for (const { note } of approvals) {
    check(everyone.texts.some((item) => item.page === 1 && item.text === note), `remarks: "${note}" is not on page one (${itemCount} items)`);
  }
}
for (const [itemCount, repeat] of [[3, 30], [12, 30], [22, 200]]) {
  const longApprovals = approvals.map((approval, index) => ({
    ...approval, note: `${`${approval.note} `.repeat(repeat)}ReviewEnd${index}`,
  }));
  const overflow = await render(`${itemCount} items long remarks x${repeat}`, makeItems(itemCount), { order_note: 'Keep the original remarks visible.', approvalRemarks: longApprovals });
  check(overflow.times('Keep the original remarks visible.') === 1, 'remarks: the order note is still present with long approvals');
  check(longApprovals.every((_, index) => overflow.times(`ReviewEnd${index}`) === 1), 'remarks: the end of each long comment is printed once');
}

// Markup in dealer data is just text on the page.
const markup = await render('markup', makeItems(3), { Dealer_Name: '<script>alert(1)</script>' });
check(markup.times('<script>alert(1)</script>') >= 1, 'markup: dealer name must print literally');

console.log(`pages: ${Object.entries(shapes).map(([count, { pages }]) => `${count} items=${pages}`).join(', ')}; checks failed=${failures}`);
if (!failures) console.log('order pdf ok');
process.exit(failures ? 1 : 0);
