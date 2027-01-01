// Integration test for correcting an advance dealer's wallet payment (accountant asks,
// Admin approves), run against a real, throwaway Postgres database.
//
// Run: IT_DATABASE_URL=postgresql://user:pass@localhost:5432/anydb node -r dotenv/config scripts/verify-wallet-correction.mjs
//   IT_DATABASE_URL  any database on a LOCAL server (used only to CREATE/DROP the test DB)
//   IT_KEEP_DB=1     keep the seeded DB afterwards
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

// ── Check runner: every check runs, failures are collected and reported ───────
const results = [];
async function check(section, name, fn) {
  try {
    await fn();
    results.push({ section, name, ok: true });
    console.log(`  ✓ [${section}] ${name}`);
  } catch (error) {
    results.push({ section, name, ok: false });
    console.log(`  ✗ [${section}] ${name}\n      ${String(error?.stack ?? error).split('\n').slice(0, 6).join('\n      ')}`);
  }
}
// The HTTP status a call fails with, or 'ok'.
const statusOf = async (promise) => { try { await promise; return 'ok'; } catch (error) { return error.status ?? String(error); } };
const isoDaysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

let prisma;
let exitCode = 0;
try {
  console.log(`Creating ${DB_NAME} …`);
  await server.$executeRawUnsafe(`CREATE DATABASE "${DB_NAME}"`);
  const migrate = spawnSync(process.execPath, [resolvePath(ROOT, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
    cwd: ROOT, env: { ...process.env, DATABASE_URL: TEST_URL, DIRECT_URL: TEST_URL }, encoding: 'utf8', // prisma.config.ts migrates DIRECT_URL first
  });
  if (migrate.status !== 0) throw new Error(`Migrations failed; nothing else can run.\n${migrate.stdout}\n${migrate.stderr}`);

  // The app's prisma singleton reads DATABASE_URL when first imported, so point it at the test DB first.
  process.env.DATABASE_URL = TEST_URL;
  process.env.PROJ_ROOT ??= ROOT;
  register(pathToFileURL(resolvePath(HERE, 'invoice-ts-loader.mjs')).href);
  // next/server ships no "exports" map, so plain-node ESM needs the file name.
  register(`data:text/javascript,${encodeURIComponent('export async function resolve(s, c, n) { return n(s === "next/server" || s === "next/headers" ? s + ".js" : s, c); }')}`);

  ({ prisma } = await import('@/server/db/prisma'));
  const [{ db }] = await prisma.$queryRaw`select current_database() as db`;
  assert.equal(db, DB_NAME, 'the app client must be connected to the throwaway database');
  const { recordLedgerPayment, getBillPayments, requestPaymentCorrection, listPaymentCorrections, reviewPaymentCorrection, getDealerLedger, getDealerLedgerTransactions } = await import('@/lib/ledgerSystem');
  const { applyWalletChange, getWalletSnapshot } = await import('@/lib/postgresWallet');
  const { openSettlementForWalletClosure } = await import('@/lib/walletSettlement');

  console.log('Seeding …');
  const user = (email, role) => prisma.user.create({ data: { email, normalizedEmail: email, passwordHash: 'it', role, status: 'ACTIVE' } });
  const actor = async (role) => ({ userId: (await user(`it-${role.toLowerCase()}@example.test`, role)).id, sessionId: 'it', role, displayName: `IT ${role}` });
  const accountant = await actor('ACCOUNTANT');
  const admin = await actor('ADMIN');
  const makeDealer = async (code, data) => prisma.dealerProfile.create({ data: { userId: (await user(`it-dealer-${code}@example.test`, 'DEALER')).id, businessName: `IT ${code}`, dealerCode: code, discountPercent: 50, termsAcceptedAt: new Date(), ...data } });
  const dealer = await makeDealer('9101', { wallet: { create: { status: 'ACTIVE' } } });
  const other = await makeDealer('9102', { wallet: { create: { status: 'ACTIVE' } } });
  const creditDealer = await makeDealer('9103', { creditDays: 30 });
  const id = String(dealer.id);

  const wallet = () => prisma.dealerWallet.findUniqueOrThrow({ where: { dealerId: dealer.id } });
  const balance = async () => Number((await wallet()).balancePaise) / 100;
  const pay = (key, amount) => recordLedgerPayment(accountant, id, { idempotencyKey: key, amount, paymentMode: 'NEFT', referenceId: `UTR-${key}` });
  const today = new Date().toISOString().slice(0, 10);
  const ask = (paymentId, amount, extra = {}, by = accountant, dealerId = id) => requestPaymentCorrection(by, dealerId, { paymentId, amount, paymentDate: today, reason: 'typed one zero extra', ...extra });
  const review = (requestId, action = 'approve', by = admin, note = '') => reviewPaymentCorrection(by, { id: requestId, action, note });
  const adjustments = () => prisma.walletTransaction.findMany({ where: { dealerId: dealer.id, type: 'ADJUSTMENT' }, orderBy: { id: 'asc' } });

  // Rs 50,000 entered instead of Rs 5,000; Rs 30,000 already spent.
  const paymentId = (await pay('A', 50000)).transaction.id;
  await prisma.$transaction((tx) => applyWalletChange(tx, dealer.id, 'ORDER_DEBIT', 30000, { note: 'IT order' }));

  await check('Request', 'the wallet payment is listed; the order debit is not', async () => {
    const rows = await getBillPayments(accountant, id, '');
    assert.deepEqual(rows.map((row) => [row.id, row.amount]), [[paymentId, 50000]]);
  });
  await check('Request', 'refused: admin asking, negative amount, no reason, nothing changed, another dealer', async () => {
    assert.equal(await statusOf(ask(paymentId, 5000, {}, admin)), 403);
    assert.equal(await statusOf(ask(paymentId, -1)), 400);
    assert.equal(await statusOf(ask(paymentId, 5000, { reason: ' ' })), 400);
    assert.equal(await statusOf(ask(paymentId, 50000)), 400);
    assert.equal(await statusOf(ask(paymentId, 5000, {}, accountant, String(other.id))), 404);
  });
  await check('Reject', 'a second pending request is refused; rejecting changes nothing', async () => {
    const { requestId } = await ask(paymentId, 5000);
    assert.equal(await statusOf(ask(paymentId, 4000)), 409);
    assert.equal(await balance(), 20000, 'pending must not move the wallet');
    assert.equal(await statusOf(review(requestId, 'approve', accountant)), 403);
    assert.equal(await statusOf(review(requestId, 'reject')), 400);
    await review(requestId, 'reject', admin, 'not needed');
    assert.equal(await balance(), 20000);
    assert.equal((await adjustments()).length, 0);
  });
  await check('Approve', 'admin queue shows the wallet request; approving twice at once applies it once', async () => {
    const { requestId } = await ask(paymentId, 5000, { paymentDate: '2026-12-20' });
    const [row] = await listPaymentCorrections(admin, 'pending');
    assert.equal(row.bill, null);
    assert.equal(row.walletBalance, 20000);
    const outcomes = await Promise.all([statusOf(review(requestId)), statusOf(review(requestId))]);
    assert.deepEqual(outcomes.sort(), [409, 'ok'].sort());
    assert.equal(await balance(), -25000);
    assert.equal((await adjustments()).length, 1);
  });
  await check('Approve', 'the original row keeps its amount and gets the note; the entry shows the changed amount', async () => {
    const original = await prisma.walletTransaction.findUniqueOrThrow({ where: { id: BigInt(paymentId) } });
    assert.equal(original.amountPaise, 5_000_000n);
    assert.match(original.note, /\[corrected: amount Rs 50000 -> Rs 5000, date .* -> 2026-12-20 on /);
    const [entry] = await adjustments();
    assert.equal(entry.amountPaise, 4_500_000n);
    assert.match(entry.note, /Rs 50000 -> Rs 5000/);
    assert.equal(entry.metadata.correctsTransactionId, paymentId);
    const saved = await wallet();
    assert.equal(saved.totalCreditedPaise, 500_000n);
    assert.equal(saved.totalConsumedPaise, 3_000_000n);
  });
  await check('Display', 'wallet card and ledger show the corrected date, direction and amount', async () => {
    const card = (await getWalletSnapshot(prisma, dealer.id)).transactions;
    assert.equal(card.find((tx) => tx.type === 'adjustment').direction, 'debit');
    assert.equal(String(card.find((tx) => tx.id === paymentId).createdAt).slice(0, 10), '2026-12-20');
    const { data } = await getDealerLedgerTransactions(accountant, id, {});
    assert.equal(data.find((tx) => tx.id === paymentId).date.slice(0, 10), '2026-12-20');
    assert.equal(data.find((tx) => tx.type === 'adjustment').debit, 45000);
    assert.equal((await getBillPayments(accountant, id, ''))[0].amount, 5000);
    assert.equal((await getDealerLedger(accountant, id)).dealer.walletBalance, -25000);
  });
  await check('Negative wallet', 'spending and switching to credit are refused', async () => {
    assert.equal(await statusOf(prisma.$transaction((tx) => applyWalletChange(tx, dealer.id, 'ORDER_DEBIT', 1))), 409);
    assert.equal(await statusOf(prisma.$transaction((tx) => openSettlementForWalletClosure(tx, dealer.id, {}))), 409);
  });
  await check('Negative wallet', 'a small top-up is accepted', async () => {
    await pay('B', 10000);
    assert.equal(await balance(), -15000);
  });
  await check('Again', 'a second correction works from the corrected amount (5,000 -> 7,000 adds 2,000)', async () => {
    await review((await ask(paymentId, 7000, { paymentDate: '2026-12-20' })).requestId);
    assert.equal(await balance(), -13000);
    const last = (await adjustments()).at(-1);
    assert.equal(last.metadata.direction, 'credit');
    assert.equal(last.amountPaise, 200_000n);
  });
  await check('Again', 'a date-only fix moves no money; removing the whole payment works', async () => {
    const before = (await adjustments()).length;
    await review((await ask(paymentId, 7000, { paymentDate: '2026-12-21' })).requestId);
    assert.equal(await balance(), -13000);
    assert.equal((await adjustments()).length, before);
    await review((await ask(paymentId, 0, { paymentDate: '2026-12-21' })).requestId);
    assert.equal(await balance(), -20000);
  });
  await check('Terms changed', 'approval is refused once the dealer is off advance, and stays pending', async () => {
    const { requestId } = await ask(paymentId, 100, { paymentDate: '2026-12-21' });
    await prisma.dealerWallet.update({ where: { dealerId: dealer.id }, data: { status: 'INACTIVE' } });
    assert.equal(await statusOf(review(requestId)), 422);
    assert.equal((await prisma.paymentCorrectionRequest.findUniqueOrThrow({ where: { id: BigInt(requestId) } })).status, 'PENDING');
    assert.equal(await balance(), -20000);
  });
  await check('Credit dealer', 'the invoice correction still rewrites the payment and the bill', async () => {
    const cid = String(creditDealer.id);
    const bill = await prisma.ledgerBill.create({ data: { dealerId: creditDealer.id, orderNumber: 'IT-1', billNumber: 'INV-1', billAmountPaise: 1_000_000n, billDate: new Date() } });
    const paid = await recordLedgerPayment(accountant, cid, { idempotencyKey: 'C', billId: String(bill.id), amount: 5000, paymentMode: 'NEFT', paymentDate: today });
    assert.equal(await statusOf(ask(paid.transaction.id, 0, { paymentMode: 'NEFT' }, accountant, cid)), 400);
    assert.equal(await statusOf(ask(paid.transaction.id, 3000, {}, accountant, cid)), 400, 'mode still required');
    const { requestId } = await ask(paid.transaction.id, 3000, { paymentMode: 'UPI' }, accountant, cid);
    assert.equal((await review(requestId)).billPaid, 3000);
    assert.equal((await prisma.walletTransaction.findUniqueOrThrow({ where: { id: BigInt(paid.transaction.id) } })).amountPaise, 300_000n);
    assert.equal((await prisma.ledgerBill.findUniqueOrThrow({ where: { id: bill.id } })).paidAmountPaise, 300_000n);
  });

  if (process.env.IT_KEEP_DB === '1') console.log(`\nKept ${DB_NAME}.`);
} catch (error) {
  exitCode = 1;
  console.error('\nAborted:', error);
} finally {
  await prisma?.$disconnect();
  if (process.env.IT_KEEP_DB !== '1') await server.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`);
  await server.$disconnect();
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed${process.env.IT_KEEP_DB === '1' ? '' : `; ${DB_NAME} dropped`}.`);
process.exit(failed.length || exitCode ? 1 : 0);
