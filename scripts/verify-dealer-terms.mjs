// Integration test for "an active wallet makes a dealer advance" (dealerTerms in
// src/lib/dealerCreditLimit.ts), run against a throwaway Postgres database
// (created, migrated, seeded, then dropped). Every money path that used to treat
// "has credit days" as "credit dealer" is exercised through the real code.
//
// Run: IT_DATABASE_URL=postgresql://user:pass@localhost:5432/anydb npm run test:dealer-terms
//   IT_DATABASE_URL  any database on a LOCAL server (used only to CREATE/DROP the test DB)
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { register } from 'node:module';
import { dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolvePath(HERE, '..');

// ── Safety: only ever a fresh database on a local server ─────────────────────
if (!process.env.IT_DATABASE_URL) throw new Error('Set IT_DATABASE_URL to a database on a local Postgres server.');
const serverUrl = new URL(process.env.IT_DATABASE_URL);
if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(serverUrl.hostname)) {
  throw new Error(`Refusing to run against ${serverUrl.hostname}: IT_DATABASE_URL must point at localhost.`);
}
const DB_NAME = `sapoms_it_${Date.now()}`;
const testUrl = new URL(serverUrl);
testUrl.pathname = `/${DB_NAME}`;
const TEST_URL = testUrl.toString();
const server = new PrismaClient({ adapter: new PrismaPg({ connectionString: serverUrl.toString() }) });

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push(true);
    console.log(`  ✓ ${name}`);
  } catch (error) {
    results.push(false);
    console.log(`  ✗ ${name}\n      ${String(error?.stack ?? error).split('\n').slice(0, 6).join('\n      ')}`);
  }
}

let prisma;
let exitCode = 0;
try {
  console.log(`Creating ${DB_NAME} …`);
  await server.$executeRawUnsafe(`CREATE DATABASE "${DB_NAME}"`);
  const migrate = spawnSync(process.execPath, [resolvePath(ROOT, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
    cwd: ROOT, env: { ...process.env, DATABASE_URL: TEST_URL, DIRECT_URL: TEST_URL }, encoding: 'utf8',
  });
  if (migrate.status !== 0) throw new Error(`Migrations failed:\n${migrate.stdout}\n${migrate.stderr}`);

  // The app's prisma singleton reads DATABASE_URL when first imported.
  process.env.DATABASE_URL = TEST_URL;
  process.env.PROJ_ROOT ??= ROOT;
  register(pathToFileURL(resolvePath(HERE, 'invoice-ts-loader.mjs')).href);
  register(`data:text/javascript,${encodeURIComponent('export async function resolve(s, c, n) { return n(s === "next/server" || s === "next/headers" ? s + ".js" : s, c); }')}`);

  ({ prisma } = await import('@/server/db/prisma'));
  const [{ db }] = await prisma.$queryRaw`select current_database() as db`;
  assert.equal(db, DB_NAME, 'the app client must be connected to the throwaway database');

  const { createDealerOrder } = await import('@/lib/dealerOrderCreate');
  const { placeOrderForApprovedDiscount } = await import('@/lib/discountApprovalOrder');
  const { findUnsetTermsDealers, getDealerCreditStatus, UNSET_TERMS_MESSAGE } = await import('@/lib/dealerCreditLimit');
  const { extendDealerCredit, getCollectiveLedger, getDealerLedger, recordLedgerPayment, setLedgerBillCreditNote, setLedgerBillDebitNote, updateLedgerBill } = await import('@/lib/ledgerSystem');
  const { cancelPostgresOrder } = await import('@/lib/postgresOrderStatus');
  const { fillDealerFields } = await import('@/server/terms-content');
  const { agreementView, dealersMissingSignature, resetDealerSignatures } = await import('@/server/terms-signatures');
  const { DEFAULT_TERMS_BLOCKS, formatAgreementDate } = await import('@/components/terms/TermsDocument');
  const { applyOrderEdit } = await import('@/lib/orderEditApply');
  const { buildOrderEditRevision } = await import('@/lib/orderOverlays');
  const { GET: overlayGET } = await import('@/app/api/order-overlays/[id]/route');
  const { updateAdminDealer } = await import('@/server/modules/admin/dealers/dealers.service');

  // ── Seed ────────────────────────────────────────────────────────────────────
  console.log('Seeding …');
  const user = (email, role) => prisma.user.create({ data: { email, normalizedEmail: email, passwordHash: 'it-no-login', role, status: 'ACTIVE' } });
  const adminUser = await user('it-admin@example.test', 'ADMIN');
  const adminProfile = await prisma.adminProfile.create({ data: { userId: adminUser.id, displayName: 'IT Admin' } });
  const adminActor = { userId: adminUser.id, sessionId: 'it', role: 'ADMIN', profileId: adminProfile.id, adminId: adminProfile.id };
  const accountantActor = { userId: (await user('it-accountant@example.test', 'ACCOUNTANT')).id, sessionId: 'it', role: 'ACCOUNTANT' };
  const staffUser = await user('it-staff@example.test', 'STAFF');
  const staff = await prisma.staffProfile.create({ data: { userId: staffUser.id, displayName: 'IT Staff', staffRoleType: '2' } });

  async function seedDealer(businessName, dealerCode, { creditDays = null, creditLimitPaise = null, wallet = null } = {}) {
    const dealerUser = await user(`it-${dealerCode}@example.test`, 'DEALER');
    const dealer = await prisma.dealerProfile.create({ data: { userId: dealerUser.id, businessName, dealerCode, discountPercent: 50, creditDays, creditLimitPaise, termsAcceptedAt: new Date() } });
    if (wallet) await prisma.dealerWallet.create({ data: { dealerId: dealer.id, ...wallet } });
    await prisma.dealerStaffAssignment.create({ data: { dealerId: dealer.id, staffId: staff.id } });
    return dealer;
  }
  // A 1-paisa credit limit on the advance dealer: any credit check would block its orders.
  const ADV = await seedDealer('IT Advance (credit days saved)', '9101', { creditDays: 30, creditLimitPaise: 1n, wallet: { status: 'ACTIVE', balancePaise: 10_000_000n } });
  const BROKE = await seedDealer('IT Advance, empty wallet', '9102', { creditDays: 30, wallet: { status: 'ACTIVE', balancePaise: 0n } });
  const CRED = await seedDealer('IT Credit', '9103', { creditDays: 30, creditLimitPaise: 1_000_000_000n });
  const UNSET = await seedDealer('IT Unset', '9104');
  const UNSET_OFF = await seedDealer('IT Unset, wallet off', '9105', { wallet: { status: 'INACTIVE' } });

  // ── Helpers ─────────────────────────────────────────────────────────────────
  const fields = (packs = 1) => ({ productorder: JSON.stringify([{ catNo: 'OM285-020', quantityPacks: packs }]) });
  const place = (dealer, packs) => prisma.$transaction((tx) => createDealerOrder(tx, fields(packs), dealer.id, { userId: dealer.userId, role: 'DEALER', displayName: 'IT' }));
  const balance = async (dealer) => (await prisma.dealerWallet.findUnique({ where: { dealerId: dealer.id } }))?.balancePaise ?? 0n;
  const walletTx = (orderId, type) => prisma.walletTransaction.findMany({ where: { orderId, ...(type ? { type } : {}) } });
  const orderCount = (dealer) => prisma.order.count({ where: { dealerId: dealer.id } });
  const rejectsWith = (code) => (error) => { assert.equal(error.code, code, error.message); return true; };
  const loadTerms = (dealer) => prisma.dealerProfile.findUniqueOrThrow({ where: { id: dealer.id }, select: { id: true, creditDays: true, creditLimitPaise: true, tempCreditLimitPaise: true, wallet: true } });
  let requestId = 990_000n;
  const approve = (dealer) => prisma.$transaction((tx) => placeOrderForApprovedDiscount(tx, {
    id: ++requestId, dealerId: dealer.id, orderId: null, orderDraftId: null,
    orderSnapshot: { products: [{ sku: 'IT-DISC', productName: 'IT Discounted', quantity: 1, packSize: 1, grossAmount: 1000, finalAmount: 800 }] },
    grossAmountPaise: 100_000n, requestedDiscountAmountPaise: 20_000n, requestedNetPayableAmountPaise: 80_000n,
  }, { userId: adminUser.id }));
  async function editPacks(order, packs, dealer) {
    const effective = (await (await overlayGET(new Request('http://it.local'), { params: Promise.resolve({ id: String(order.id) }) })).json()).data;
    const requestedItems = effective.effectiveItems.map((item) => ({ ...item, originalLineId: item.orderdata_id, orderdata_item_quantity: String(packs) }));
    const revision = buildOrderEditRevision({ orderId: effective.orderId, baseOrder: effective.originalOrder, originalItems: effective.effectiveItems, requestedItems, expectedRevision: effective.latestRevision, actor: { role: 'dealer', actorId: String(dealer.userId) } });
    await prisma.$transaction((tx) => applyOrderEdit(tx, order.id, revision));
  }

  // ── Placing an order ────────────────────────────────────────────────────────
  console.log('\nPlacing an order');
  let advOrder;
  await check('advance dealer with credit days saved pays from the wallet; credit limit ignored', async () => {
    const before = await balance(ADV);
    const { order, wallet } = await place(ADV);
    advOrder = order;
    assert.equal(wallet?.used, true);
    assert.equal(await balance(ADV), before - order.finalPayableAmountPaise);
    assert.equal((await walletTx(order.id, 'ORDER_DEBIT')).length, 1);
  });
  await check('advance dealer without enough balance is blocked', async () => {
    await assert.rejects(place(BROKE), rejectsWith('insufficient_balance'));
    assert.equal(await orderCount(BROKE), 0);
  });
  await check('credit dealer orders against the credit limit, wallet untouched', async () => {
    const { order } = await place(CRED);
    assert.equal((await walletTx(order.id)).length, 0);
    await prisma.dealerProfile.update({ where: { id: CRED.id }, data: { creditLimitPaise: 1n } });
    await assert.rejects(place(CRED), rejectsWith('credit_limit_exceeded'));
    await prisma.dealerProfile.update({ where: { id: CRED.id }, data: { creditLimitPaise: 1_000_000_000n } });
  });
  await check('dealer with neither wallet nor credit days is blocked with the message', async () => {
    for (const dealer of [UNSET, UNSET_OFF]) {
      await assert.rejects(place(dealer), (error) => { assert.deepEqual([error.code, error.message], ['credit_terms_missing', UNSET_TERMS_MESSAGE]); return true; });
      assert.equal(await orderCount(dealer), 0);
    }
  });

  // ── Credit status ───────────────────────────────────────────────────────────
  console.log('\nCredit status');
  await check('no credit status for the advance dealer; credit dealer still has one', async () => {
    assert.equal(await getDealerCreditStatus(prisma, await loadTerms(ADV)), null);
    assert.notEqual(await getDealerCreditStatus(prisma, await loadTerms(CRED)), null);
  });

  // ── Discount approval ───────────────────────────────────────────────────────
  console.log('\nDiscount approval');
  let discountOrder;
  await check('advance dealer: the approved order is paid from the wallet', async () => {
    const before = await balance(ADV);
    discountOrder = await approve(ADV);
    assert.equal(await balance(ADV), before - 80_000n);
    assert.equal((await walletTx(discountOrder.id, 'ORDER_DEBIT')).length, 1);
  });
  await check('advance dealer without enough balance: approval blocked and rolled back', async () => {
    await assert.rejects(approve(BROKE), rejectsWith('insufficient_balance'));
    assert.equal(await orderCount(BROKE), 0);
  });
  await check('dealer with neither: approval blocked with the dealer named', async () => {
    await assert.rejects(approve(UNSET), (error) => { assert.equal(error.code, 'credit_terms_missing'); assert.match(error.message, /Credit days for IT Unset are not set/); return true; });
    assert.equal(await orderCount(UNSET), 0);
  });
  await check('credit dealer: approved order goes on credit, wallet untouched', async () => {
    const order = await approve(CRED);
    assert.equal((await walletTx(order.id)).length, 0);
  });
  await check('cancelling the advance dealer\'s discount order refunds the wallet', async () => {
    const before = await balance(ADV);
    await cancelPostgresOrder(String(discountOrder.id), adminActor, 'IT cancel');
    assert.equal(await balance(ADV), before + 80_000n);
  });

  // ── Order edits ─────────────────────────────────────────────────────────────
  console.log('\nOrder edits');
  await check('editing the advance dealer\'s wallet-paid order moves wallet money despite saved credit days', async () => {
    const before = await balance(ADV);
    await editPacks(advOrder, 2, ADV);
    const after = await prisma.order.findUniqueOrThrow({ where: { id: advOrder.id } });
    assert.equal(await balance(ADV), before - (after.finalPayableAmountPaise - advOrder.finalPayableAmountPaise));
  });
  await check('editing an old credit-era order of the advance dealer leaves the wallet alone', async () => {
    // Simulate an order placed while the dealer was still on credit (no wallet debit).
    await prisma.dealerWallet.update({ where: { dealerId: ADV.id }, data: { status: 'INACTIVE' } });
    await prisma.dealerProfile.update({ where: { id: ADV.id }, data: { creditLimitPaise: null } });
    const { order } = await place(ADV);
    await prisma.dealerWallet.update({ where: { dealerId: ADV.id }, data: { status: 'ACTIVE' } });
    await prisma.dealerProfile.update({ where: { id: ADV.id }, data: { creditLimitPaise: 1n } });
    const before = await balance(ADV);
    await editPacks(order, 2, ADV);
    assert.equal(await balance(ADV), before);
    assert.equal((await walletTx(order.id)).length, 0);
  });

  // ── Payments and credit extension ───────────────────────────────────────────
  console.log('\nPayments and credit extension');
  await check('advance dealer: a payment without a bill tops up the wallet', async () => {
    const before = await balance(ADV);
    await recordLedgerPayment(accountantActor, String(ADV.id), { amount: 500, paymentMode: 'NEFT' }, 'it-pay-adv');
    assert.equal(await balance(ADV), before + 50_000n);
  });
  await check('advance dealer: a payment against an old credit bill settles the bill only', async () => {
    const bill = await prisma.ledgerBill.create({ data: { dealerId: ADV.id, orderNumber: 'IT-OLD-1', billAmountPaise: 300_000n, billDate: new Date() } });
    const before = await balance(ADV);
    await recordLedgerPayment(accountantActor, String(ADV.id), { amount: 1000, paymentMode: 'NEFT', billId: String(bill.id) }, 'it-pay-adv-bill');
    assert.equal((await prisma.ledgerBill.findUniqueOrThrow({ where: { id: bill.id } })).paidAmountPaise, 100_000n);
    assert.equal(await balance(ADV), before);
  });
  await check('credit dealer: a payment never reaches a wallet', async () => {
    await recordLedgerPayment(accountantActor, String(CRED.id), { amount: 500, paymentMode: 'NEFT' }, 'it-pay-cred');
    const wallet = await prisma.dealerWallet.findUnique({ where: { dealerId: CRED.id } });
    assert.deepEqual([wallet?.status ?? 'INACTIVE', wallet?.balancePaise ?? 0n], ['INACTIVE', 0n]);
  });
  await check('extending credit is refused for the advance dealer, allowed for the credit dealer', async () => {
    await assert.rejects(extendDealerCredit(adminActor, String(ADV.id), { type: 'days', days: 5 }), /not on credit terms/);
    await prisma.ledgerBill.create({ data: { dealerId: CRED.id, orderNumber: 'IT-CRED-1', billAmountPaise: 100_000n, billDate: new Date() } });
    const bill = await prisma.ledgerBill.findFirstOrThrow({ where: { dealerId: CRED.id, orderNumber: 'IT-CRED-1' } });
    await extendDealerCredit(adminActor, String(CRED.id), { type: 'days', days: 5, billIds: [String(bill.id)] });
  });
  await check('credit days extend only the selected bill, and the extension can be removed', async () => {
    const [picked, other] = await Promise.all(['IT-EXT-1', 'IT-EXT-2'].map((orderNumber) =>
      prisma.ledgerBill.create({ data: { dealerId: CRED.id, orderNumber, billAmountPaise: 100_000n, billDate: new Date() } })));
    const days = async (bill) => (await prisma.ledgerBill.findUniqueOrThrow({ where: { id: bill.id } })).extraCreditDays;
    await assert.rejects(extendDealerCredit(adminActor, String(CRED.id), { type: 'days', days: 7 }), /Select the bills/);
    await extendDealerCredit(adminActor, String(CRED.id), { type: 'days', days: 7, billIds: [String(picked.id)] });
    assert.deepEqual([await days(picked), await days(other)], [7, 0]);
    await extendDealerCredit(adminActor, String(CRED.id), { type: 'remove_days', billIds: [String(picked.id)] });
    assert.equal(await days(picked), 0);
  });
  await check('a debit note moves the bill amount and can be removed, never below what is paid', async () => {
    const bill = await prisma.ledgerBill.create({ data: { dealerId: CRED.id, orderNumber: 'IT-DN-1', billAmountPaise: 100_000n, paidAmountPaise: 90_000n, billDate: new Date() } });
    const read = () => prisma.ledgerBill.findUniqueOrThrow({ where: { id: bill.id } });
    await assert.rejects(setLedgerBillDebitNote(accountantActor, String(CRED.id), { billId: String(bill.id), debitNote: 50 }), /reason/);
    await setLedgerBillDebitNote(accountantActor, String(CRED.id), { billId: String(bill.id), debitNote: 150, reason: 'Freight' });
    assert.deepEqual([(await read()).billAmountPaise, (await read()).debitNotePaise], [115_000n, 15_000n]);
    await setLedgerBillDebitNote(accountantActor, String(CRED.id), { billId: String(bill.id), debitNote: 0 });
    assert.deepEqual([(await read()).billAmountPaise, (await read()).debitNotePaise], [100_000n, 0n]);
    // 1000 incl. a 200 debit note, 900 paid: removing the note would leave 800 < 900.
    await prisma.ledgerBill.update({ where: { id: bill.id }, data: { debitNotePaise: 20_000n, billAmountPaise: 100_000n } });
    await assert.rejects(setLedgerBillDebitNote(accountantActor, String(CRED.id), { billId: String(bill.id), debitNote: 0 }), /already paid/);
  });

  await check('invoice credit replaces and removes the deduction across ledger, credit limit, order, and ageing', async () => {
    const { listUnpaidBills } = await import('@/server/reports/billAgeing');
    const dealer = await seedDealer('IT Invoice Credit', '9196', { creditDays: 30, creditLimitPaise: 2_000_000n });
    const order = await prisma.order.create({ data: {
      dealerId: dealer.id, orderNumber: 'IT-CREDIT-ORDER', orderDate: new Date('2026-11-05'), status: 'PROCESSING',
      acceptanceStatus: 'ACCEPTED', fulfilmentStatus: 'IN_PROCESS', finalPayableAmountPaise: 1_000_000n,
    } });
    const bill = await prisma.ledgerBill.create({ data: {
      dealerId: dealer.id, orderId: order.id, orderNumber: String(order.id), billNumber: 'IT-CREDIT', billDate: new Date('2026-11-06'),
      billAmountPaise: 1_000_000n,
    } });
    const id = String(dealer.id);
    const billId = String(bill.id);
    const note = (creditNote, actor = accountantActor) => setLedgerBillCreditNote(actor, id, {
      billId, creditNote, reason: 'Goods returned',
    });
    await recordLedgerPayment(accountantActor, id, { billId, amount: 3000, paymentMode: 'NEFT' }, 'it-credit-paid');
    await assert.rejects(note(1000, adminActor), { status: 403 });
    await assert.rejects(setLedgerBillCreditNote(accountantActor, String(CRED.id), { billId, creditNote: 1000, reason: 'Returned' }), { status: 404 });
    await assert.rejects(setLedgerBillCreditNote(accountantActor, id, { billId, creditNote: 1000 }), { status: 400 });
    await assert.rejects(note(null), { status: 400 });
    await assert.rejects(note(10001), /original invoice/);
    await assert.rejects(note(7001), /already paid/);

    const first = await note(1000);
    assert.deepEqual([first.bill.billAmount, first.bill.creditNote, first.bill.paidAmount], [9000, 1000, 3000]);
    assert.equal((await note(1000)).changed, false);
    const detail = await getDealerLedger(accountantActor, id);
    assert.deepEqual(detail.summary, { totalDebit: 9000, totalCredit: 3000, netBalance: 6000 });
    assert.equal(detail.orders[0].settlement.dueAmount, 6000);
    const list = (await getCollectiveLedger(accountantActor)).find(row => row.Dealer_Id === id);
    assert.deepEqual([list.pendingDues, list.netBalance], [6000, 6000]);
    const terms = await getDealerCreditStatus(prisma, await loadTerms(dealer));
    assert.deepEqual([terms.usedPaise, terms.remainingPaise], [600_000n, 1_400_000n]);
    const [aged] = await listUnpaidBills({ id: dealer.id });
    assert.deepEqual([aged.billAmount, aged.unpaidAmount], [9000, 6000]);

    assert.equal((await note(1500)).bill.billAmount, 8500);
    const edit = await updateLedgerBill(accountantActor, id, {
      billId, billAmount: 8700, billNumber: 'IT-CREDIT', billDate: '2026-11-06', reason: 'Revised invoice', keepPdfUrls: [],
    });
    assert.deepEqual([edit.bill.billAmount, edit.bill.creditNote], [8700, 1500]);
    const removed = await note(0);
    assert.deepEqual([removed.bill.billAmount, removed.bill.paidAmount, removed.bill.creditNote], [10200, 3000, 0]);

    const audit = await prisma.authAuditLog.findMany({ where: { entity: 'INVOICE', entityId: billId } });
    assert.equal(audit.filter(row => row.metadata?.change === 'credit_note').length, 3);
    assert.equal(await prisma.walletTransaction.count({ where: { dealerId: dealer.id } }), 1);

    await recordLedgerPayment(accountantActor, id, { billId, amount: 500, paymentMode: 'Credit Note', narration: 'Settlement' }, 'it-credit-settlement-mode');
    const afterSettlement = (await getDealerLedger(accountantActor, id)).bills[0];
    assert.deepEqual([afterSettlement.billAmount, afterSettlement.paidAmount], [10200, 3500]);
  });

  await check('credits preserve existing debit notes and can reduce an unpaid bill to zero', async () => {
    const bill = await prisma.ledgerBill.create({ data: {
      dealerId: CRED.id, orderNumber: 'IT-LEGACY-DEBIT', billDate: new Date('2026-11-06'), billAmountPaise: 115_000n,
      debitNotePaise: 15_000n, debitNoteReason: 'Previous freight charge',
    } });
    const credit = (id, amount) => setLedgerBillCreditNote(accountantActor, String(CRED.id), {
      billId: String(id), creditNote: amount, reason: 'Full credit',
    });
    await assert.rejects(credit(bill.id, 1001), /original invoice/);
    const withDebit = (await credit(bill.id, 1000)).bill;
    assert.deepEqual([withDebit.billAmount, withDebit.debitNote, withDebit.debitNoteReason], [150, 150, 'Previous freight charge']);
    const unpaid = await prisma.ledgerBill.create({ data: {
      dealerId: CRED.id, orderNumber: 'IT-FULL-CREDIT', billDate: new Date('2026-11-06'), billAmountPaise: 100_000n,
    } });
    assert.deepEqual((({ billAmount, paidAmount }) => [billAmount, paidAmount])((await credit(unpaid.id, 1000)).bill), [0, 0]);
    const edited = await updateLedgerBill(accountantActor, String(CRED.id), {
      billId: String(unpaid.id), billAmount: 0, billDate: '2026-11-07', reason: 'Correct date',
    });
    assert.equal(edited.bill.billDate, '2026-11-07');
    assert.equal((await credit(unpaid.id, 0)).bill.billAmount, 1000);
  });

  await check('an invoice credit racing a payment or wallet settlement keeps paid at or below the adjusted amount', async () => {
    const { applySettlement } = await import('@/lib/walletSettlement');
    const dealer = await seedDealer('IT Credit Race', '9197', { creditDays: 30, creditLimitPaise: 2_000_000n });
    const id = String(dealer.id);
    const settlement = await prisma.walletSettlement.create({
      data: { dealerId: dealer.id, originalPaise: 100_000n, remainingPaise: 100_000n, status: 'OPEN' },
    });
    for (const mode of ['payment', 'settlement']) {
      const bill = await prisma.ledgerBill.create({ data: {
        dealerId: dealer.id, orderNumber: 'IT-RACE-' + mode, billDate: new Date('2026-11-06'), billAmountPaise: 100_000n,
      } });
      const billId = String(bill.id);
      const results = await Promise.allSettled([
        setLedgerBillCreditNote(accountantActor, id, { billId, creditNote: 500, reason: 'Concurrent adjustment' }),
        mode === 'payment'
          ? recordLedgerPayment(accountantActor, id, { billId, amount: 700, paymentMode: 'NEFT' }, 'it-credit-race-pay')
          : applySettlement(accountantActor, String(settlement.id), { billId, amount: 700 }, 'it-credit-race-settle'),
      ]);
      assert(results.some(result => result.status === 'fulfilled'));
      for (const result of results) {
        if (result.status === 'rejected') assert([409, 422].includes(result.reason.status), result.reason.message);
      }
      const recorded = await prisma.ledgerBill.findUniqueOrThrow({ where: { id: bill.id } });
      assert(recorded.paidAmountPaise <= recorded.billAmountPaise);
      assert.equal(recorded.billAmountPaise + recorded.creditNotePaise, 100_000n);
      if (results[1].status === 'rejected') {
        assert.equal(recorded.paidAmountPaise, 0n);
        assert.equal(await prisma.walletTransaction.count({ where: { dealerId: dealer.id, metadata: { path: ['billId'], equals: billId } } }), 0);
      }
    }
  });

  // ── Terms document ──────────────────────────────────────────────────────────
  console.log('\nTerms document');
  await check('credit days are printed for the credit dealer only', async () => {
    const text = async (dealer) => (await fillDealerFields(DEFAULT_TERMS_BLOCKS, dealer.id)).map((block) => block.text).join('\n');
    assert.match(await text(CRED), /30 DAYS/);
    assert.doesNotMatch(await text(ADV), /30 DAYS/);
    assert.equal((await text(ADV)).match(/Not applicable \(100% advance payment\)/g)?.length, 2);
    assert.doesNotMatch(await text(ADV), /\[CREDIT/);
    assert.doesNotMatch(await text(CRED), /Not applicable/);
  });
  await check('the agreement is dated today until the dealer signs, then keeps that day', async () => {
    const actor = { role: 'DEALER', dealerId: CRED.id, userId: CRED.userId };
    const dated = async (date) => (await agreementView(actor, CRED.id)).blocks.some((block) => block.text.includes(`Date: ${formatAgreementDate(date)}*`));
    const sign = (slot, signedAt) => prisma.termsSignature.create({ data: { dealerId: CRED.id, slot, signedAt, signerUserId: CRED.userId, signerRole: 'DEALER', signerName: 'IT', image: 'x', document: [] } });
    const adminSees = async (date) => (await agreementView(adminActor, CRED.id)).blocks.some((block) => block.text.includes(`Date: ${date}*`));
    const missing = async () => (await dealersMissingSignature([CRED.id, ADV.id])).has(CRED.id);
    // 20:00 UTC is already the next day in India.
    const signedAt = new Date('2026-03-04T20:00:00Z');
    assert.equal(formatAgreementDate(signedAt), '5 March 2026');
    await sign('Authorized Signatory', signedAt);
    assert(await dated(new Date()), 'another signer must not fix the date');
    assert(await adminSees('Not signed yet'));
    assert.equal(await missing(), true);
    await sign('Dealer signature', signedAt);
    assert(await dated(signedAt));
    assert(await adminSees('5 March 2026'));
    assert.equal(await missing(), false);
    assert((await dealersMissingSignature([ADV.id])).has(ADV.id), 'one dealer signing must not cover another');
    // Editing the document voids the signature.
    await prisma.appSetting.create({ data: { key: `terms:dealer:${CRED.id}`, value: DEFAULT_TERMS_BLOCKS } });
    assert(await adminSees('Not signed yet'));
    assert.equal(await missing(), true);
    await prisma.appSetting.delete({ where: { key: `terms:dealer:${CRED.id}` } });
  });
  await check('resetting signatures needs the typed confirmation, keeps the old rows and asks the dealer to sign again', async () => {
    const dealerActor = { role: 'DEALER', dealerId: CRED.id, userId: CRED.userId };
    const accepted = async (dealer) => (await prisma.dealerProfile.findUniqueOrThrow({ where: { id: dealer.id } })).termsAcceptedAt;
    const { email } = await prisma.user.findUniqueOrThrow({ where: { id: CRED.userId } });
    const rows = await prisma.termsSignature.count({ where: { dealerId: CRED.id } });
    assert.deepEqual((await agreementView(dealerActor, CRED.id)).signable, []);

    for (const [ids, typed] of [[[CRED.id], 'CONFIRM'], [[CRED.id, CRED.id], 'CONFIRM'], [[CRED.id, ADV.id], 'confirm'], [[CRED.id, ADV.id], email], [[], 'CONFIRM'], [[CRED.id, 999999n], 'CONFIRM']]) {
      await assert.rejects(resetDealerSignatures(adminActor, ids, typed), (error) => ['INVALID_REQUEST', 'CONFLICT'].includes(error.code));
    }
    assert(await accepted(CRED), 'a refused reset must change nothing');

    const before = await accepted(CRED);
    assert.equal(await resetDealerSignatures(adminActor, [CRED.id], ` ${email.toUpperCase()} `), 1);
    assert.equal(await accepted(CRED), null);
    assert(await accepted(ADV), 'other dealers are untouched');
    const view = await agreementView(dealerActor, CRED.id);
    assert.deepEqual(view.signable, ['Dealer signature']);
    assert.deepEqual(Object.keys(view.signatures), ['Authorized Signatory'], "only the dealer's own signature is reset");
    assert.equal(await prisma.termsSignature.count({ where: { dealerId: CRED.id } }), rows);
    const log = await prisma.authAuditLog.findFirstOrThrow({ where: { eventType: 'DEALER_SIGNATURES_RESET' } });
    assert.deepEqual(log.oldValues.accepted, [{ dealerId: String(CRED.id), termsAcceptedAt: before.toISOString() }]);

    // Signing again counts, and the new signature replaces the old one.
    await prisma.termsSignature.create({ data: { dealerId: CRED.id, slot: 'Dealer signature', signerUserId: CRED.userId, signerRole: 'DEALER', signerName: 'IT again', image: 'y', document: [] } });
    await prisma.dealerProfile.update({ where: { id: CRED.id }, data: { termsAcceptedAt: new Date() } });
    assert.equal((await agreementView(dealerActor, CRED.id)).signatures['Dealer signature'].signerName, 'IT again');

    assert.equal(await resetDealerSignatures(adminActor, [CRED.id, ADV.id], 'CONFIRM'), 2);
    assert.deepEqual([await accepted(CRED), await accepted(ADV)], [null, null]);
  });

  // ── Switching through the dealer edit (what an admin actually does) ─────────
  console.log('\nSwitching credit ↔ advance through the dealer edit');
  const SW = await seedDealer('IT Switcher', '9106', { creditDays: 45, creditLimitPaise: 1_000_000_000n });
  await check('credit → advance: wallet on, credit days kept, orders now come out of the wallet', async () => {
    await updateAdminDealer(SW.id, { walletActive: true }, adminActor);
    const row = await loadTerms(SW);
    assert.deepEqual([row.wallet.status, row.creditDays], ['ACTIVE', 45]);
    await assert.rejects(place(SW), rejectsWith('insufficient_balance')); // ₹0 wallet: blocked, not put on credit
    await recordLedgerPayment(accountantActor, String(SW.id), { amount: 50_000, paymentMode: 'NEFT' }, 'it-switch-topup');
    const before = await balance(SW);
    const { order } = await place(SW);
    assert.equal(await balance(SW), before - order.finalPayableAmountPaise);
    assert.equal(await getDealerCreditStatus(prisma, await loadTerms(SW)), null);
  });
  await check('advance → credit: leftover wallet money goes to a settlement, saved credit days apply again', async () => {
    const leftover = await balance(SW);
    await updateAdminDealer(SW.id, { walletActive: false }, adminActor); // credit days not re-entered
    const row = await loadTerms(SW);
    assert.deepEqual([row.wallet.status, row.wallet.balancePaise, row.creditDays], ['INACTIVE', 0n, 45]);
    const settlement = await prisma.walletSettlement.findFirstOrThrow({ where: { dealerId: SW.id, status: 'OPEN' } });
    assert.equal(settlement.remainingPaise, leftover);
    const { order } = await place(SW);
    assert.equal((await walletTx(order.id)).length, 0);
    assert.notEqual(await getDealerCreditStatus(prisma, await loadTerms(SW)), null);
  });
  await check('switching back to advance waits until the accountant settles that money', async () => {
    await assert.rejects(updateAdminDealer(SW.id, { walletActive: true }, adminActor), /must settle or void it before switching back to advance/);
    assert.equal((await loadTerms(SW)).wallet.status, 'INACTIVE');
  });

  // ── Admin alert ─────────────────────────────────────────────────────────────
  console.log('\nAdmin alert');
  const unsetNames = async () => (await findUnsetTermsDealers(prisma)).map((dealer) => dealer.businessName);
  await check('the alert lists exactly the dealers who cannot order', async () => {
    assert.deepEqual(await unsetNames(), ['IT Unset', 'IT Unset, wallet off']);
  });
  await check('adding credit days (or turning the wallet on) clears the alert and ordering works', async () => {
    await prisma.dealerProfile.update({ where: { id: UNSET.id }, data: { creditDays: 15 } });
    await prisma.dealerWallet.update({ where: { dealerId: UNSET_OFF.id }, data: { status: 'ACTIVE', balancePaise: 10_000_000n } });
    assert.deepEqual(await unsetNames(), []);
    await place(UNSET);
    await place(UNSET_OFF);
  });
} catch (error) {
  exitCode = 1;
  console.error('\nAborted:', error);
} finally {
  await prisma?.$disconnect();
  await server.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`);
  await server.$disconnect();
}

const failed = results.filter((ok) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed; ${DB_NAME} dropped.`);
process.exit(failed || exitCode ? 1 : 0);
