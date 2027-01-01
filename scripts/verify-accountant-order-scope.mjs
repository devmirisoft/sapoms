// Integration test for an Accountant's order scope, run against a real, throwaway Postgres
// database (created, migrated, seeded, then dropped). Ticked regions and tagged staff narrow
// the accepted orders an Accountant sees, and a direct order URL (/api/order-access) must
// hold to exactly the same scope as the Orders list.
//
// Run: IT_DATABASE_URL=postgresql://user:pass@localhost:5432/anydb npm run test:accountant-scope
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

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ✓ ${name}`);
  } catch (error) {
    results.push({ name, ok: false });
    console.log(`  ✗ ${name}\n      ${String(error?.stack ?? error).split('\n').slice(0, 6).join('\n      ')}`);
  }
}

let prisma;
let exitCode = 0;
try {
  console.log(`Creating ${DB_NAME} …`);
  await server.$executeRawUnsafe(`CREATE DATABASE "${DB_NAME}"`);
  const migrate = spawnSync(process.execPath, [resolvePath(ROOT, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
    cwd: ROOT, env: { ...process.env, DATABASE_URL: TEST_URL, DIRECT_URL: TEST_URL }, encoding: 'utf8', // prisma.config.ts migrates DIRECT_URL first
  });
  assert.equal(migrate.status, 0, `${migrate.stdout}\n${migrate.stderr}`);

  // The app's prisma singleton reads DATABASE_URL when first imported, so point it at the test DB first.
  process.env.DATABASE_URL = TEST_URL;
  process.env.PROJ_ROOT ??= ROOT;
  register(pathToFileURL(resolvePath(HERE, 'invoice-ts-loader.mjs')).href);
  // next/server ships no "exports" map, so plain-node ESM needs the file name.
  register(`data:text/javascript,${encodeURIComponent('export async function resolve(s, c, n) { return n(s === "next/server" || s === "next/headers" ? s + ".js" : s, c); }')}`);

  ({ prisma } = await import('@/server/db/prisma'));
  const [{ db }] = await prisma.$queryRaw`select current_database() as db`;
  assert.equal(db, DB_NAME, 'the app client must be connected to the throwaway database');
  const { listPostgresOrderPage } = await import('@/lib/postgresOrders');
  const { resolveOrderAccess } = await import('@/lib/orderAccess');

  // ── Seed: a North and a South dealer, one Staff member, four orders, three Accountants ──
  console.log('Seeding …');
  let n = 0;
  const user = (role) => {
    const email = `it-${role.toLowerCase()}-${++n}@example.test`;
    return prisma.user.create({ data: { email, normalizedEmail: email, passwordHash: 'x', role, status: 'ACTIVE' } });
  };
  const dealer = async (region, code) => {
    const u = await user('DEALER');
    return { u, d: await prisma.dealerProfile.create({ data: { userId: u.id, businessName: `IT ${region}`, dealerCode: code, discountPercent: 0, termsAcceptedAt: new Date(), region } }) };
  };
  const north = await dealer('NORTH_1', '9201');
  const south = await dealer('SOUTH_1', '9202');
  const staff = await prisma.staffProfile.create({ data: { userId: (await user('STAFF')).id, displayName: 'IT Staff' } });
  const order = (label, { u, d }, data = {}) => prisma.order.create({
    data: { orderNumber: `IT/26-27/${label}`, dealerId: d.id, createdByUserId: u.id, status: 'ACCEPTED', acceptanceStatus: 'ACCEPTED', ...data },
  });
  const O = {
    northAccepted: await order('N-ACC', north),
    southAccepted: await order('S-ACC', south),
    southByStaff: await order('S-STAFF', south, { assignedStaffId: staff.id }),
    northPending: await order('N-PEND', north, { status: 'AWAITING_ACCEPTANCE', acceptanceStatus: 'AWAITING' }),
  };
  const accountant = async (data) => {
    const profile = await prisma.accountantProfile.create({ data: { userId: (await user('ACCOUNTANT')).id, displayName: 'IT Accountant', ...data } });
    return { role: 'accountant', actorId: profile.id.toString() };
  };
  const untagged = await accountant({});
  const northOnly = await accountant({ regions: ['NORTH_1'] });
  const staffOnly = await accountant({ taggedStaffIds: [staff.id] });
  const admin = { role: 'admin', actorId: '1' };

  // Which of the four orders the actor can open by URL, and which its Orders list shows.
  const byUrl = async (actor) => {
    const open = [];
    for (const [key, o] of Object.entries(O)) {
      const access = await resolveOrderAccess(o.id.toString(), { actor, assignedDealerIds: [] });
      if (access.visible) open.push(key);
      else assert.equal(access.reason, 'forbidden', `${key} should be forbidden, not ${access.reason}`);
    }
    return open.sort();
  };
  const keyOf = new Map(Object.entries(O).map(([key, o]) => [o.id.toString(), key]));
  const inList = async (actor) => {
    const { rows } = await listPostgresOrderPage({ actor, page: 1, pageSize: 100, filters: {} });
    return rows.map((row) => keyOf.get(String(row.order_id))).filter(Boolean).sort();
  };

  console.log('\nDirect order URL');
  await check('an Accountant with nothing ticked opens every accepted order, never a pending one', async () => {
    assert.deepEqual(await byUrl(untagged), ['northAccepted', 'southAccepted', 'southByStaff']);
  });
  await check('an Accountant with North ticked opens only the North dealer\'s accepted order', async () => {
    assert.deepEqual(await byUrl(northOnly), ['northAccepted']);
  });
  await check('an Accountant with a Staff member tagged opens only that Staff member\'s order', async () => {
    assert.deepEqual(await byUrl(staffOnly), ['southByStaff']);
  });
  await check('Admin still opens every order, pending included', async () => {
    assert.deepEqual(await byUrl(admin), Object.keys(O).sort());
  });

  console.log('\nURL and list agree');
  for (const [name, actor] of [['nothing ticked', untagged], ['North ticked', northOnly], ['Staff tagged', staffOnly]]) {
    await check(`${name}: the Orders list shows exactly the orders the URL opens`, async () => {
      assert.deepEqual(await inList(actor), await byUrl(actor));
    });
  }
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
