/**
 * Seeds a few dummy dealers for local/dev testing. Password of each is its email.
 * Mirrors the admin dealer-create flow: user + dealer profile + ADMIN_DEALER_CREATED
 * audit row by the first admin. Existing emails are skipped, so re-running is safe.
 *
 * Usage: node scripts/seed-dummy-dealers.mjs
 */
import { PrismaClient } from './prisma.mjs';
import { randomBytes, scrypt as scryptCallback } from 'node:crypto';
import { promisify } from 'node:util';

const prisma = new PrismaClient();
const scrypt = promisify(scryptCallback);

async function hashPassword(password) {
  const salt = randomBytes(16).toString('base64url');
  return `scrypt:${salt}:${(await scrypt(password, salt, 64)).toString('hex')}`;
}

const dealers = [
  { code: 'DUMMY01', name: 'Ambala Scientific Traders', city: 'Ambala', state: 'Haryana', phone: '9876510001', contact: 'Rohit Sharma' },
  { code: 'DUMMY02', name: 'Chandigarh Lab Supplies', city: 'Chandigarh', state: 'Chandigarh', phone: '9876510002', contact: 'Neha Verma' },
  { code: 'DUMMY03', name: 'Ludhiana Glassware Co', city: 'Ludhiana', state: 'Punjab', phone: '9876510003', contact: 'Amit Gill' },
  { code: 'DUMMY04', name: 'Delhi Chemicals & Instruments', city: 'New Delhi', state: 'Delhi', phone: '9876510004', contact: 'Priya Kapoor' },
];

async function main() {
  const admin = await prisma.user.findFirst({ where: { role: 'ADMIN', deletedAt: null }, orderBy: { id: 'asc' }, select: { id: true } });
  if (!admin) throw new Error('No admin user to own the dummy dealers');

  for (const d of dealers) {
    const email = `${d.code.toLowerCase()}@dummydealer.test`;
    if (await prisma.user.findUnique({ where: { normalizedEmail: email }, select: { id: true } })) {
      console.log(`skip  ${email} (exists)`);
      continue;
    }
    await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: { email, normalizedEmail: email, username: email, normalizedUsername: email, passwordHash: await hashPassword(email), role: 'DEALER', status: 'ACTIVE' },
      });
      const dealer = await tx.dealerProfile.create({
        data: {
          userId: user.id, dealerCode: d.code, businessName: d.name, phone: d.phone, city: d.city, state: d.state,
          contactName: d.contact, creditDays: 30, creditLimitPaise: 50_000_00n, createdByUserId: admin.id,
        },
      });
      await tx.authAuditLog.create({
        data: {
          eventType: 'ADMIN_DEALER_CREATED', action: 'CREATE', entity: 'DEALER', entityId: dealer.id.toString(),
          actorId: admin.id, role: 'ADMIN',
          newValues: { businessName: d.name, dealerCode: d.code, email, city: d.city, state: d.state },
          metadata: { dealerId: dealer.id.toString(), userId: admin.id.toString(), source: 'seed-dummy-dealers' },
        },
      });
      console.log(`added ${email} -> dealer ${dealer.id} (${d.name})`);
    });
  }
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); }).finally(() => prisma.$disconnect());
