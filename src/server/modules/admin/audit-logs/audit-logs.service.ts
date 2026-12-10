import { prisma } from "@/server/db/prisma";
import { mapAuditLogToDto } from "./audit-logs.mapper";
import { auditLogsRepository } from "./audit-logs.repository";
import type { AdminAuditLogDto, AdminAuditLogListInput } from "./audit-logs.types";

function actorUserId(log: AdminAuditLogDto) {
  // Older rows predate the actor columns and kept the id in metadata only.
  const id = log.actorId ?? log.metadata?.userId;
  return typeof id === "string" && /^\d+$/.test(id) ? id : null;
}

/** Many writers pass an actor without a displayName; look the name up so the trail never shows a bare id. */
async function fillActorNames(logs: AdminAuditLogDto[]) {
  const ids = [...new Set(logs.filter((log) => !log.actorName).map(actorUserId).filter((id): id is string => Boolean(id)))];
  if (!ids.length) return logs;

  const users = await prisma.user.findMany({
    where: { id: { in: ids.map(BigInt) } },
    select: {
      id: true,
      email: true,
      adminProfile: { select: { displayName: true } },
      accountantProfile: { select: { displayName: true } },
      staffProfile: { select: { displayName: true } },
      dealerProfile: { select: { businessName: true } },
    },
  });
  const byId = new Map(users.map((user) => [user.id.toString(), user]));

  return logs.map((log) => {
    const user = !log.actorName ? byId.get(actorUserId(log) ?? "") : undefined;
    if (!user) return log;
    const name =
      user.adminProfile?.displayName ||
      user.staffProfile?.displayName ||
      user.accountantProfile?.displayName ||
      user.dealerProfile?.businessName ||
      null;
    return { ...log, actorName: name, actorEmail: log.actorEmail ?? user.email };
  });
}

export async function listAdminAuditLogs(input: AdminAuditLogListInput) {
  const { items, total } = await auditLogsRepository.list(input);
  return { items: await fillActorNames(items.map(mapAuditLogToDto)), total };
}
