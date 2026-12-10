/**
 * Checks the admin audit log names every actor instead of showing a bare user id.
 * Signs in as the first admin with a throwaway 10-minute session (deleted at the end),
 * reads every page of GET /api/admin/audit-logs from a running dev server, and fails
 * if any row whose actor still exists comes back without a name.
 *
 * Usage: node scripts/verify-audit-actor-names.mjs [baseUrl=http://127.0.0.1:3000]
 */
import { PrismaClient } from './prisma.mjs';
import jwt from 'jsonwebtoken';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const base = process.argv[2] ?? 'http://127.0.0.1:3000';
const prisma = new PrismaClient();
const actorUserId = (log) => {
  const id = log.actorId ?? log.metadata?.userId;
  return typeof id === 'string' && /^\d+$/.test(id) ? id : null;
};

const admin = await prisma.user.findFirst({ where: { role: 'ADMIN', deletedAt: null, status: 'ACTIVE' }, orderBy: { id: 'asc' } });
assert.ok(admin, 'no active admin');
const session = await prisma.authSession.create({
  data: { id: randomUUID(), userId: admin.id, refreshTokenHash: `verify-audit-${randomUUID()}`, expiresAt: new Date(Date.now() + 10 * 60_000) },
});

try {
  const token = jwt.sign(
    { sub: admin.id.toString(), role: admin.role, sid: session.id, tokenVersion: admin.tokenVersion },
    process.env.JWT_SECRET.trim(),
    { algorithm: 'HS256', expiresIn: 600, issuer: process.env.AUTH_JWT_ISSUER?.trim() || 'omsons', audience: process.env.AUTH_JWT_AUDIENCE?.trim() || 'omsons-web' },
  );

  const logs = [];
  for (let page = 1; ; page++) {
    const res = await fetch(`${base}/api/admin/audit-logs?limit=100&page=${page}`, { headers: { cookie: `omsons_access=${token}` } });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    const items = body.items ?? body.data?.items ?? body.data;
    assert.ok(Array.isArray(items), `unexpected body: ${JSON.stringify(body).slice(0, 200)}`);
    logs.push(...items);
    if (items.length < 100) break;
  }

  const ids = [...new Set(logs.map(actorUserId).filter(Boolean))];
  const existing = new Set((await prisma.user.findMany({ where: { id: { in: ids.map(BigInt) } }, select: { id: true } })).map((u) => u.id.toString()));
  const storedUnnamed = await prisma.authAuditLog.count({ where: { actorName: null } });

  const missing = logs.filter((log) => !log.actorName && existing.has(actorUserId(log) ?? ''));
  assert.deepEqual(missing.map((l) => l.id), [], 'rows with a known actor but no name');

  const seeded = logs.filter((log) => log.metadata?.source === 'seed-dummy-dealers');
  for (const log of seeded) assert.ok(log.actorName && log.actorName !== `User ${actorUserId(log)}`, `seeded row ${log.id} unnamed`);

  const named = logs.filter((log) => existing.has(actorUserId(log) ?? '')).length;
  console.log(`OK  ${logs.length} rows read; ${named} with a known actor, all named (${storedUnnamed} stored without a name); seeded dealer rows -> "${seeded[0]?.actorName}"`);
  const orphans = logs.filter((log) => actorUserId(log) && !existing.has(actorUserId(log)));
  if (orphans.length) console.log(`    ${orphans.length} row(s) point at deleted users and fall back to "User <id>"`);
} finally {
  await prisma.authSession.delete({ where: { id: session.id } });
  await prisma.$disconnect();
}
