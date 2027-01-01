import "server-only";

import { Prisma, type SalesRegion, type UserStatus } from "@prisma/client";
import { prisma } from "@/server/db/prisma";
import { paginationToPrisma } from "@/server/admin/admin-pagination";
import { AdminRouteError } from "@/server/admin/admin-errors";
import { normalizeEmail } from "@/server/auth/providers/postgres-auth.provider";
import { hashPassword } from "@/server/auth/password";
import { citiesForStates, statesForCities } from "@/lib/places";
import { formatSalesRegionLabel, SALES_REGION_OPTIONS } from "@/lib/salesRegions";
import { AUDIT_ACTION, AUDIT_ENTITY, type AuditAction } from "@/lib/auditActions";
import { createAuditLog } from "@/server/audit/audit-log";
import type { AdminStaffListInput, AdminStaffRecord, CreateAdminStaffInput, UpdateAdminStaffInput, UpdateStaffStatusInput } from "./staff.types";
import { staffPageWindow } from "./staff.paging";
import type { AuthActor } from "@/server/auth/session";
import { getRegionStates } from "@/server/sales-region-states";

function buildWhere(input: AdminStaffListInput): Prisma.StaffProfileWhereInput {
  const role: Prisma.StaffProfileWhereInput = input.role === "ASM"
    ? { user: { role: "ASM" }, ...(input.salesRegion ? { OR: [{ parentRsm: { salesRegion: input.salesRegion } }, { salesRegion: input.salesRegion }] } : {}) }
    : {};
  const search = input.search.trim();
  if (!search) return role;
  return {
    ...role,
    OR: [
      { displayName: { contains: search, mode: "insensitive" } },
      { designation: { contains: search, mode: "insensitive" } },
      { location: { contains: search, mode: "insensitive" } },
      { user: { email: { contains: search, mode: "insensitive" } } },
      { user: { username: { contains: search, mode: "insensitive" } } },
    ],
  };
}

const include = {
  user: { select: { id: true, email: true, username: true, status: true, role: true } },
  parentRsm: { select: { id: true, displayName: true, user: { select: { id: true, email: true } } } },
  parentAsm: { select: { id: true, displayName: true, user: { select: { id: true, email: true } } } },
  rsmLinks: { orderBy: { rsmId: "asc" }, select: { rsm: { select: { id: true, displayName: true, user: { select: { id: true, email: true } } } } } },
  reportingManager: { select: { id: true, displayName: true, user: { select: { id: true, email: true } } } },
} satisfies Prisma.StaffProfileInclude;

const nsmWhereBase: Prisma.AdminProfileWhereInput = { user: { role: "NSM", status: "ACTIVE", deletedAt: null } };

// The list shows an inactive NSM too (like inactive staff), so it can be reactivated.
const nsmListWhere: Prisma.AdminProfileWhereInput = { user: { role: "NSM", deletedAt: null } };

function buildNsmWhere(input: AdminStaffListInput): Prisma.AdminProfileWhereInput {
  const search = input.search.trim();
  if (!search) return nsmListWhere;
  return {
    ...nsmListWhere,
    OR: [
      { displayName: { contains: search, mode: "insensitive" } },
      { user: { email: { contains: search, mode: "insensitive" } } },
    ],
  };
}

function conflict(message: string, code: string) {
  return new AdminRouteError("CONFLICT", message, { code });
}

function invalid(message: string, code: string, details?: Record<string, unknown>) {
  return new AdminRouteError("INVALID_REQUEST", message, { code, ...details });
}

function notFound(message: string, code = "NOT_FOUND") {
  return new AdminRouteError("NOT_FOUND", message, { code });
}

function cleanOptional(value: string | undefined) {
  return value === undefined ? undefined : value.trim();
}

function uniqueStrings(values?: string[]) {
  return [...new Set((values ?? []).map((value) => value.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function parseId(value: string | undefined, code: string) {
  if (!value) return null;
  try {
    return BigInt(value);
  } catch {
    throw invalid("Invalid staff hierarchy id", code, { value });
  }
}

function assertSubset(selected: string[], allowed: string[], code: string, label: "states" | "cities" = "states") {
  const allowedSet = new Set(allowed.map((entry) => entry.toLowerCase()));
  const outside = selected.filter((entry) => !allowedSet.has(entry.toLowerCase()));
  if (!outside.length) return;
  const scope = label === "cities" ? "parent ASM" : "parent RSM";
  throw invalid(`Selected ${label} must be within the ${scope} scope`, code, { [label]: outside });
}

// Personal info shared by staff_profiles and the NSM's admin_profiles row.
// Undefined keys are skipped by Prisma, so an update only touches what was sent.
function personalData(input: CreateAdminStaffInput | UpdateAdminStaffInput) {
  return {
    location: input.location,
    mobileNo: input.mobileNo,
    alternateNo: input.alternateNo,
    permanentAddress: input.permanentAddress,
    localAddress: input.localAddress,
    gender: input.gender,
    dob: input.dob,
    nationality: input.nationality,
    maritalStatus: input.maritalStatus,
    qualification: input.qualification,
    emergencyContactNo1: input.emergencyContactNo1,
    emergencyContactNo2: input.emergencyContactNo2,
  };
}

const nsmInclude = { user: { select: { id: true, email: true, username: true, status: true, role: true } } } satisfies Prisma.AdminProfileInclude;

function nsmRecord(profile: Prisma.AdminProfileGetPayload<{ include: typeof nsmInclude }>): AdminStaffRecord {
  return {
    id: profile.id,
    displayName: profile.displayName,
    designation: "NSM",
    location: profile.location,
    mobileNo: profile.mobileNo,
    alternateNo: profile.alternateNo,
    permanentAddress: profile.permanentAddress,
    localAddress: profile.localAddress,
    gender: profile.gender,
    dob: profile.dob,
    nationality: profile.nationality,
    maritalStatus: profile.maritalStatus,
    qualification: profile.qualification,
    emergencyContactNo1: profile.emergencyContactNo1,
    emergencyContactNo2: profile.emergencyContactNo2,
    staffRoleType: "NSM",
    salesRegion: null,
    warehouse: null,
    parentRsmId: null,
    parentAsmId: null,
    assignedStates: [],
    assignedCities: [],
    reportingManagerId: null,
    parentRsm: null,
    parentAsm: null,
    rsmLinks: [],
    reportingManager: null,
    user: profile.user,
  };
}

// Writes through the shared audit service so these rows carry action/entity and
// before/after alongside the metadata they always had. Still inside the caller's
// transaction, so the record and the change it describes commit together.
async function audit(
  tx: Prisma.TransactionClient,
  actor: AuthActor,
  eventType: string,
  metadata: Record<string, unknown>,
  trail?: { action: AuditAction; oldValues?: Record<string, unknown> | null; newValues?: Record<string, unknown> | null },
) {
  // Staff profiles and the NSM's admin profile are separate id sequences, so the
  // record is addressed by whichever key the caller passed.
  const entityId = (metadata.staffId ?? metadata.nsmId ?? metadata.userId) as string | undefined;

  await createAuditLog({
    tx,
    actor,
    eventType,
    action: trail?.action ?? AUDIT_ACTION.UPDATE,
    entity: AUDIT_ENTITY.STAFF,
    entityId,
    oldValues: trail?.oldValues ?? null,
    newValues: trail?.newValues ?? null,
    metadata,
  });
}

// Deactivating must also cut the staff member off mid-session: bumping the
// token version invalidates issued access tokens, revoking kills refresh.
async function applyUserStatus(tx: Prisma.TransactionClient, userId: bigint, status: UserStatus) {
  const disable = status !== "ACTIVE";
  await tx.user.update({ where: { id: userId }, data: { status, ...(disable ? { tokenVersion: { increment: 1 } } : {}) } });
  if (disable) await tx.authSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
}

// An admin-set password logs the staff member out everywhere: the old
// credential is gone, so every session and token minted under it must die too.
async function applyPasswordReset(tx: Prisma.TransactionClient, userId: bigint, password: string) {
  await tx.user.update({ where: { id: userId }, data: { passwordHash: await hashPassword(password), tokenVersion: { increment: 1 }, failedLoginCount: 0, loginLockedUntil: null } });
  await tx.authSession.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } });
}

async function ensureUniqueEmail(tx: Prisma.TransactionClient, email: string, currentUserId?: bigint) {
  const normalizedEmail = normalizeEmail(email);
  const duplicate = await tx.user.findUnique({ where: { normalizedEmail }, select: { id: true } });
  if (duplicate && duplicate.id !== currentUserId) throw conflict("Email already exists", "EMAIL_CONFLICT");
  return normalizedEmail;
}

async function resolveRsm(tx: Prisma.TransactionClient, id: bigint | null) {
  if (!id) throw invalid("RSM parent is required", "RSM_PARENT_REQUIRED");
  const rsm = await tx.staffProfile.findFirst({
    where: { id, user: { role: "RSM", status: "ACTIVE", deletedAt: null } },
    select: { id: true, assignedStates: true, salesRegion: true },
  });
  if (!rsm) throw invalid("Selected RSM was not found", "RSM_PARENT_INVALID", { rsmId: id.toString() });
  return rsm;
}

// A Staff member's RSM links: any number (including none), any region.
async function resolveRsmIds(tx: Prisma.TransactionClient, ids: string[] | undefined) {
  const wanted = [...new Set((ids ?? []).map((id) => parseId(id, "STAFF_RSM_INVALID")!))];
  if (!wanted.length) return [];
  const found = await tx.staffProfile.findMany({
    where: { id: { in: wanted }, user: { role: "RSM", status: "ACTIVE", deletedAt: null } },
    select: { id: true },
  });
  const missing = wanted.filter((id) => !found.some((rsm) => rsm.id === id));
  if (missing.length) throw invalid("Selected RSM was not found", "STAFF_RSM_INVALID", { rsmIds: missing.map(String) });
  return wanted;
}

async function resolveAsm(tx: Prisma.TransactionClient, id: bigint | null) {
  if (!id) throw invalid("ASM parent is required", "ASM_PARENT_REQUIRED");
  const asm = await tx.staffProfile.findFirst({
    where: { id, user: { role: "ASM", status: "ACTIVE", deletedAt: null } },
    select: { id: true, parentRsmId: true, assignedStates: true, salesRegion: true, parentRsm: { select: { salesRegion: true } } },
  });
  // An ASM in a region with no RSM yet has no parent; it carries its own region.
  if (!asm) throw invalid("Selected ASM was not found", "ASM_PARENT_INVALID", { asmId: id.toString() });
  return { id: asm.id, parentRsmId: asm.parentRsmId, assignedStates: asm.assignedStates, region: asm.salesRegion ?? asm.parentRsm?.salesRegion ?? null };
}

/**
 * Where an ASM or Sales Manager sits, and the states its territory is cut from.
 * A named ASM or RSM wins; otherwise the region's active RSM is used. A region
 * with no RSM leaves the person floating there - the NSM covers their approvals
 * (sales-scope fallback) and the region's own state list is their territory
 * until an RSM is created and adopts them (adoptFloatingStaff).
 */
async function resolveSalesParent(tx: Prisma.TransactionClient, asmId: bigint | null, rsmId: bigint | null, region: SalesRegion | null | undefined) {
  if (asmId) {
    const asm = await resolveAsm(tx, asmId);
    return { parentAsmId: asm.id as bigint | null, parentRsmId: asm.parentRsmId, region: asm.region, scopeStates: asm.assignedStates };
  }
  const rsm = rsmId
    ? await resolveRsm(tx, rsmId)
    : region
      ? await tx.staffProfile.findFirst({ where: { salesRegion: region, user: { role: "RSM", status: "ACTIVE", deletedAt: null } }, select: { id: true, assignedStates: true, salesRegion: true } })
      : null;
  if (rsm) return { parentAsmId: null as bigint | null, parentRsmId: rsm.id as bigint | null, region: rsm.salesRegion, scopeStates: rsm.assignedStates };
  if (!region) throw invalid("Region is required", "STAFF_REGION_REQUIRED");
  return { parentAsmId: null as bigint | null, parentRsmId: null as bigint | null, region, scopeStates: (await getRegionStates(tx))[region] ?? [] };
}

// A new or reactivated RSM takes in the ASMs and Sales Managers already floating in its region.
async function adoptFloatingStaff(tx: Prisma.TransactionClient, rsmId: bigint, region: SalesRegion | null) {
  if (!region) return;
  await tx.staffProfile.updateMany({
    where: { salesRegion: region, parentRsmId: null, staffRoleType: { in: ["ASM", "1"] } },
    data: { parentRsmId: rsmId },
  });
}

async function resolveNsm(tx: Prisma.TransactionClient, id: bigint | null) {
  if (!id) throw invalid("NSM reporting manager is required", "RSM_NSM_REQUIRED");
  const nsm = await tx.adminProfile.findFirst({
    where: { id, user: { role: "NSM", status: "ACTIVE", deletedAt: null } },
    select: { id: true },
  });
  if (!nsm) throw invalid("Selected NSM was not found", "RSM_NSM_INVALID", { nsmId: id.toString() });
  return nsm;
}

// One region, one RSM. Status is ignored on purpose: a deactivated RSM still
// holds its region, so reactivating can never produce two RSMs for one region.
async function assertRegionFree(tx: Prisma.TransactionClient, salesRegion: SalesRegion | null, exceptStaffId: bigint | null) {
  if (!salesRegion) throw invalid("RSM region is required", "RSM_REGION_REQUIRED");
  const taken = await tx.staffProfile.findFirst({
    where: {
      salesRegion,
      ...(exceptStaffId ? { id: { not: exceptStaffId } } : {}),
      user: { role: "RSM", deletedAt: null },
    },
    select: { displayName: true },
  });
  if (!taken) return;
  throw conflict(`${formatSalesRegionLabel(salesRegion)} already has an RSM (${taken.displayName})`, "RSM_REGION_TAKEN");
}

export class PostgresAdminStaffRepository {
  // The NSM lives in admin_profiles, so it is fetched whole (create() caps it at
  // one) rather than paged.
  private async findNsmRecords(input: AdminStaffListInput): Promise<AdminStaffRecord[]> {
    const profiles = await prisma.adminProfile.findMany({
      where: buildNsmWhere(input),
      include: nsmInclude,
      orderBy: { id: "desc" },
      take: 50,
    });
    return profiles.map(nsmRecord);
  }

  async list(input: AdminStaffListInput): Promise<{ items: AdminStaffRecord[]; total: number }> {
    const { skip, take } = paginationToPrisma(input);

    if (input.role === "NSM") {
      const nsmItems = await this.findNsmRecords(input);
      return { items: nsmItems.slice(skip, skip + take), total: nsmItems.length };
    }

    // includeNsm puts the NSM rows at the head of the combined list, so the
    // staff query is offset by however many of them this page already used.
    const nsmItems = input.includeNsm ? await this.findNsmRecords(input) : [];
    const where = buildWhere(input);
    const staffWindow = staffPageWindow(nsmItems.length, skip, take);
    const [staff, total] = await Promise.all([
      prisma.staffProfile.findMany({ where, include, orderBy: { id: "desc" }, skip: staffWindow.skip, take: staffWindow.take }),
      prisma.staffProfile.count({ where }),
    ]);
    return { items: [...nsmItems.slice(skip, skip + take), ...staff], total: total + nsmItems.length };
  }

  async findById(staffId: bigint): Promise<AdminStaffRecord | null> {
    return prisma.staffProfile.findUnique({ where: { id: staffId }, include });
  }

  async findNsmById(nsmId: bigint): Promise<AdminStaffRecord | null> {
    const profile = await prisma.adminProfile.findFirst({
      where: { id: nsmId, user: { role: "NSM", deletedAt: null } },
      include: nsmInclude,
    });
    if (!profile) return null;
    return nsmRecord(profile);
  }

  async create(input: CreateAdminStaffInput, actor: AuthActor): Promise<AdminStaffRecord> {
    return prisma.$transaction(async (tx) => {
      if (input.role === "NSM") {
        const existingNsm = await tx.adminProfile.count({ where: nsmWhereBase });
        if (existingNsm >= 1) throw conflict("An NSM already exists", "NSM_LIMIT_REACHED");
      }
      if (input.role === "RSM") {
        const existingRsm = await tx.staffProfile.count({ where: { user: { role: "RSM", status: "ACTIVE", deletedAt: null } } });
        if (existingRsm >= SALES_REGION_OPTIONS.length) throw conflict("All regions already have an RSM assigned", "RSM_LIMIT_REACHED");
        await assertRegionFree(tx, input.salesRegion ?? null, null);
      }

      const normalizedEmail = await ensureUniqueEmail(tx, input.email);
      const passwordHash = await hashPassword(input.password);
      let parentRsmId: bigint | null = null;
      let parentAsmId: bigint | null = null;
      let reportingManagerId: bigint | null = null;
      let rsmIds: bigint[] = [];
      let assignedStates = uniqueStrings(input.assignedStates);
      let assignedCities = uniqueStrings(input.assignedCities);
      let salesRegion: SalesRegion | null = input.role === "RSM" ? input.salesRegion ?? null : null;

      if (input.role === "ASM") {
        const parent = await resolveSalesParent(tx, null, parseId(input.parentRsmId, "ASM_RSM_INVALID"), input.salesRegion);
        assertSubset(assignedStates, parent.scopeStates, "ASM_STATES_OUTSIDE_RSM_SCOPE");
        parentRsmId = parent.parentRsmId;
        salesRegion = parent.region;
        assignedCities = [];
      } else if (input.role === "STAFF" && input.staffRoleType === "1") {
        const parent = await resolveSalesParent(tx, parseId(input.parentAsmId, "EXECUTIVE_ASM_INVALID"), parseId(input.parentRsmId, "EXECUTIVE_RSM_INVALID"), input.salesRegion);
        parentAsmId = parent.parentAsmId;
        parentRsmId = parent.parentRsmId;
        salesRegion = parent.region;
        // A Sales Manager works a subset of the cities in its parent's assigned
        // states; its own states are derived from those cities.
        assertSubset(assignedCities, citiesForStates(parent.scopeStates), "EXECUTIVE_CITIES_OUTSIDE_SCOPE", "cities");
        assignedStates = statesForCities(assignedCities, parent.scopeStates);
      } else if (input.role === "STAFF" && input.staffRoleType === "2") {
        rsmIds = await resolveRsmIds(tx, input.rsmIds);
        assignedStates = [];
        assignedCities = [];
      } else if (input.role === "RSM") {
        const nsm = await resolveNsm(tx, parseId(input.reportingManagerId, "RSM_NSM_INVALID"));
        reportingManagerId = nsm.id;
        assignedCities = [];
      } else {
        assignedStates = [];
        assignedCities = [];
      }

      const user = await tx.user.create({
        data: {
          email: normalizedEmail,
          normalizedEmail,
          username: normalizedEmail,
          normalizedUsername: normalizedEmail,
          passwordHash,
          role: input.role,
          status: input.status ?? "ACTIVE",
        },
      });

      if (input.role === "NSM") {
        const profile = await tx.adminProfile.create({ data: { userId: user.id, displayName: input.name, ...personalData(input) }, include: nsmInclude });
        await audit(tx, actor, "ADMIN_NSM_CREATED", { userId: user.id.toString() }, {
          action: AUDIT_ACTION.CREATE,
          newValues: { name: input.name, email: input.email, role: "NSM" },
        });
        return nsmRecord(profile);
      }

      const staff = await tx.staffProfile.create({
        data: {
          userId: user.id,
          parentRsmId,
          parentAsmId,
          displayName: input.name,
          designation: cleanOptional(input.designation),
          location: cleanOptional(input.location),
          mobileNo: cleanOptional(input.mobileNo),
          alternateNo: cleanOptional(input.alternateNo),
          permanentAddress: cleanOptional(input.permanentAddress),
          localAddress: cleanOptional(input.localAddress),
          gender: cleanOptional(input.gender),
          dob: input.dob,
          nationality: cleanOptional(input.nationality),
          maritalStatus: cleanOptional(input.maritalStatus),
          qualification: cleanOptional(input.qualification),
          emergencyContactNo1: cleanOptional(input.emergencyContactNo1),
          emergencyContactNo2: cleanOptional(input.emergencyContactNo2),
          staffRoleType: input.role === "RSM" ? "RSM" : input.role === "ASM" ? "ASM" : cleanOptional(input.staffRoleType),
          salesRegion,
          warehouse: input.warehouse ?? null,
          assignedStates,
          assignedCities,
          reportingManagerId,
          rsmLinks: { create: rsmIds.map((rsmId) => ({ rsmId })) },
        },
        include,
      });
      if (input.role === "RSM" && staff.user.status === "ACTIVE") await adoptFloatingStaff(tx, staff.id, staff.salesRegion);
      await audit(tx, actor, input.role === "RSM" ? "ADMIN_RSM_CREATED" : "ADMIN_STAFF_CREATED", { staffId: staff.id.toString(), region: staff.salesRegion, parentRsmId: staff.parentRsmId?.toString(), parentAsmId: staff.parentAsmId?.toString(), reportingManagerId: staff.reportingManagerId?.toString() }, {
        action: AUDIT_ACTION.CREATE,
        newValues: { name: input.name, email: input.email, role: input.role, salesRegion: staff.salesRegion },
      });
      return staff;
    });
  }

  async update(staffId: bigint, input: UpdateAdminStaffInput, actor: AuthActor): Promise<AdminStaffRecord> {
    return prisma.$transaction(async (tx) => {
      const current = await tx.staffProfile.findUnique({ where: { id: staffId }, include: { user: true } });
      if (!current) throw notFound("Staff member not found", "STAFF_NOT_FOUND");
      const userData: Prisma.UserUpdateInput = {};
      const staffData: Prisma.StaffProfileUpdateInput = {};
      if (input.email !== undefined) {
        const normalizedEmail = await ensureUniqueEmail(tx, input.email, current.userId);
        userData.email = normalizedEmail;
        userData.normalizedEmail = normalizedEmail;
        userData.username = normalizedEmail;
        userData.normalizedUsername = normalizedEmail;
      }
      if (input.role !== undefined) userData.role = input.role;
      if (input.name !== undefined) staffData.displayName = input.name;
      if (input.designation !== undefined) staffData.designation = input.designation;
      Object.assign(staffData, personalData(input));
      if (input.staffRoleType !== undefined) staffData.staffRoleType = input.staffRoleType;
      const nextRole = input.role ?? current.user.role;
      const nextStaffRoleType = nextRole === "ASM" ? "ASM" : nextRole === "RSM" ? "RSM" : input.staffRoleType ?? current.staffRoleType;

      if (nextRole === "RSM") {
        staffData.staffRoleType = "RSM";
        staffData.parentRsm = { disconnect: true };
        staffData.warehouse = null;
        staffData.parentAsm = { disconnect: true };
        staffData.assignedCities = [];
        if (input.salesRegion !== undefined) {
          await assertRegionFree(tx, input.salesRegion, staffId);
          staffData.salesRegion = input.salesRegion;
        } else if (current.user.role !== "RSM") {
          // Promoted into RSM without naming a region: the row would land with
          // no region at all, so refuse rather than create a regionless RSM.
          await assertRegionFree(tx, current.salesRegion, staffId);
        }
        if (input.assignedStates !== undefined) staffData.assignedStates = uniqueStrings(input.assignedStates);
        if (input.reportingManagerId !== undefined) {
          const nsm = await resolveNsm(tx, parseId(input.reportingManagerId, "RSM_NSM_INVALID"));
          staffData.reportingManager = { connect: { id: nsm.id } };
        } else if (!current.reportingManagerId) {
          // The edit form has no NSM picker, so a promotion to RSM (or an RSM saved
          // with no NSM) reports to the active NSM rather than to nobody.
          // ponytail: assumes a single active NSM; add a picker to the edit form if there can be several.
          const nsm = await tx.adminProfile.findFirst({ where: { user: { role: "NSM", status: "ACTIVE", deletedAt: null } }, select: { id: true } });
          if (nsm) staffData.reportingManager = { connect: { id: nsm.id } };
        }
      } else if (nextRole === "ASM") {
        // A new region without an RSM named means "the region's RSM, or float there".
        const rsmId = input.parentRsmId ?? (input.salesRegion !== undefined ? undefined : current.parentRsmId?.toString());
        const parent = await resolveSalesParent(tx, null, parseId(rsmId, "ASM_RSM_INVALID"), input.salesRegion ?? current.salesRegion);
        const assignedStates = uniqueStrings(input.assignedStates ?? current.assignedStates);
        assertSubset(assignedStates, parent.scopeStates, "ASM_STATES_OUTSIDE_RSM_SCOPE");
        staffData.staffRoleType = "ASM";
        staffData.salesRegion = parent.region;
        staffData.warehouse = null;
        staffData.parentRsm = parent.parentRsmId ? { connect: { id: parent.parentRsmId } } : { disconnect: true };
        staffData.parentAsm = { disconnect: true };
        staffData.assignedStates = assignedStates;
        staffData.assignedCities = [];
        staffData.reportingManager = { disconnect: true };
      } else if (nextRole === "STAFF" && nextStaffRoleType === "1") {
        // Naming only an RSM moves the Sales Manager directly under it (no ASM);
        // naming only a region puts it under that region's RSM, or floats it there.
        const newParent = input.parentAsmId !== undefined || input.parentRsmId !== undefined || input.salesRegion !== undefined;
        const parent = await resolveSalesParent(
          tx,
          parseId(input.parentAsmId ?? (newParent ? undefined : current.parentAsmId?.toString()), "EXECUTIVE_ASM_INVALID"),
          parseId(input.parentRsmId ?? (newParent ? undefined : current.parentRsmId?.toString()), "EXECUTIVE_RSM_INVALID"),
          input.salesRegion ?? current.salesRegion,
        );
        // Re-validate against the parent even when the cities were not edited: the
        // parent may have changed, or its own territory may have shrunk since.
        const assignedCities = uniqueStrings(input.assignedCities ?? current.assignedCities);
        assertSubset(assignedCities, citiesForStates(parent.scopeStates), "EXECUTIVE_CITIES_OUTSIDE_SCOPE", "cities");
        staffData.staffRoleType = "1";
        staffData.salesRegion = parent.region;
        staffData.warehouse = null;
        staffData.parentAsm = parent.parentAsmId ? { connect: { id: parent.parentAsmId } } : { disconnect: true };
        staffData.parentRsm = parent.parentRsmId ? { connect: { id: parent.parentRsmId } } : { disconnect: true };
        staffData.assignedStates = statesForCities(assignedCities, parent.scopeStates);
        staffData.assignedCities = assignedCities;
        staffData.reportingManager = { disconnect: true };
      } else if (nextRole === "STAFF" && nextStaffRoleType === "2") {
        staffData.staffRoleType = "2";
        staffData.salesRegion = null;
        if (input.warehouse !== undefined) staffData.warehouse = input.warehouse;
        if (input.rsmIds !== undefined) {
          const rsmIds = await resolveRsmIds(tx, input.rsmIds);
          staffData.rsmLinks = { deleteMany: {}, create: rsmIds.map((rsmId) => ({ rsmId })) };
        }
        staffData.parentRsm = { disconnect: true };
        staffData.parentAsm = { disconnect: true };
        staffData.assignedStates = [];
        staffData.assignedCities = [];
        staffData.reportingManager = { disconnect: true };
      } else if (nextRole === "NSM") {
        staffData.staffRoleType = null;
        staffData.salesRegion = null;
        staffData.warehouse = null;
        staffData.parentRsm = { disconnect: true };
        staffData.parentAsm = { disconnect: true };
        staffData.assignedStates = [];
        staffData.assignedCities = [];
        staffData.reportingManager = { disconnect: true };
      }
      // RSM links belong to plain Staff only; any other role drops them.
      if (!(nextRole === "STAFF" && nextStaffRoleType === "2")) staffData.rsmLinks = { deleteMany: {} };
      if (Object.keys(userData).length) await tx.user.update({ where: { id: current.userId }, data: userData });
      if (input.status !== undefined) await applyUserStatus(tx, current.userId, input.status);
      if (input.password !== undefined) {
        // Records that the password changed; the value itself is never captured.
        await applyPasswordReset(tx, current.userId, input.password);
        await audit(tx, actor, "ADMIN_STAFF_PASSWORD_CHANGED", { staffId: staffId.toString() }, { action: AUDIT_ACTION.UPDATE });
      }
      if (Object.keys(staffData).length) await tx.staffProfile.update({ where: { id: staffId }, data: staffData });
      if (nextRole === "RSM" && (input.status ?? current.user.status) === "ACTIVE") {
        await adoptFloatingStaff(tx, staffId, (staffData.salesRegion as SalesRegion | undefined) ?? current.salesRegion);
      }
      const roleChanged = current.user.role !== nextRole;
      await audit(tx, actor, "ADMIN_STAFF_UPDATED", { staffId: staffId.toString(), role: nextRole }, {
        action: roleChanged ? AUDIT_ACTION.ROLE_CHANGE : AUDIT_ACTION.UPDATE,
        ...(roleChanged ? { oldValues: { role: current.user.role }, newValues: { role: nextRole } } : {}),
      });
      return tx.staffProfile.findUniqueOrThrow({ where: { id: staffId }, include });
    });
  }

  // The NSM row lives in admin_profiles and holds no territory, hierarchy or
  // staff-only fields, so an edit is its name, login, status and personal info.
  async updateNsm(nsmId: bigint, input: UpdateAdminStaffInput, actor: AuthActor): Promise<AdminStaffRecord> {
    return prisma.$transaction(async (tx) => {
      const current = await tx.adminProfile.findFirst({ where: { id: nsmId, user: { role: "NSM", deletedAt: null } }, include: { user: true } });
      if (!current) throw notFound("Staff member not found", "STAFF_NOT_FOUND");
      // Moving an NSM into a staff role would have to move the row between
      // tables; nothing needs that, so refuse rather than half-do it.
      if (input.role !== undefined && input.role !== "NSM") throw invalid("An NSM cannot be changed into another role", "NSM_ROLE_IMMUTABLE");

      const userData: Prisma.UserUpdateInput = {};
      if (input.email !== undefined) {
        const normalizedEmail = await ensureUniqueEmail(tx, input.email, current.userId);
        userData.email = normalizedEmail;
        userData.normalizedEmail = normalizedEmail;
        userData.username = normalizedEmail;
        userData.normalizedUsername = normalizedEmail;
      }
      if (Object.keys(userData).length) await tx.user.update({ where: { id: current.userId }, data: userData });
      if (input.status !== undefined) await applyUserStatus(tx, current.userId, input.status);
      if (input.password !== undefined) {
        await applyPasswordReset(tx, current.userId, input.password);
        // Records that the password changed; the value itself is never captured.
        await audit(tx, actor, "ADMIN_NSM_PASSWORD_CHANGED", { nsmId: nsmId.toString() }, { action: AUDIT_ACTION.UPDATE });
      }
      await tx.adminProfile.update({ where: { id: nsmId }, data: { displayName: input.name, ...personalData(input) } });
      await audit(tx, actor, "ADMIN_NSM_UPDATED", { nsmId: nsmId.toString() }, { action: AUDIT_ACTION.UPDATE });

      const updated = await tx.adminProfile.findUniqueOrThrow({
        where: { id: nsmId },
        include: nsmInclude,
      });
      return nsmRecord(updated);
    });
  }

  async updateNsmStatus(nsmId: bigint, input: UpdateStaffStatusInput, actor: AuthActor): Promise<AdminStaffRecord> {
    return prisma.$transaction(async (tx) => {
      const current = await tx.adminProfile.findFirst({ where: { id: nsmId, user: { role: "NSM", deletedAt: null } }, include: { user: true } });
      if (!current) throw notFound("Staff member not found", "STAFF_NOT_FOUND");
      await applyUserStatus(tx, current.userId, input.status);
      await audit(tx, actor, "ADMIN_NSM_STATUS_CHANGED", { nsmId: nsmId.toString(), oldStatus: current.user.status, newStatus: input.status, reason: input.reason }, {
        action: AUDIT_ACTION.STATUS_CHANGE,
        oldValues: { status: current.user.status },
        newValues: { status: input.status, ...(input.reason ? { reason: input.reason } : {}) },
      });

      const updated = await tx.adminProfile.findUniqueOrThrow({
        where: { id: nsmId },
        include: nsmInclude,
      });
      return nsmRecord(updated);
    });
  }

  // Same hard delete as staff, but the RSMs reporting to this NSM block it.
  // reportingManagerId is SetNull, so without this check the delete would
  // quietly leave every RSM without a reporting manager instead of failing.
  async hardDeleteNsm(nsmId: bigint, actor: AuthActor): Promise<void> {
    await prisma.$transaction(async (tx) => {
      const nsm = await tx.adminProfile.findFirst({ where: { id: nsmId, user: { role: "NSM", deletedAt: null } }, include: { user: { select: { id: true, email: true, role: true } } } });
      if (!nsm) throw notFound("Staff member not found", "STAFF_NOT_FOUND");

      const reports = await tx.staffProfile.count({ where: { reportingManagerId: nsmId } });
      if (reports) throw conflict("Reassign the RSMs reporting to this NSM before deleting", "STAFF_HAS_REPORTS");

      await tx.adminProfile.delete({ where: { id: nsmId } });
      await tx.user.delete({ where: { id: nsm.userId } });
      await audit(tx, actor, "ADMIN_NSM_DELETED", { nsmId: nsmId.toString(), email: nsm.user.email, role: nsm.user.role }, {
        action: AUDIT_ACTION.DELETE,
        oldValues: { email: nsm.user.email, role: nsm.user.role },
      });
    });
  }

  // Hard delete: the profile and its user row leave the database. Everything
  // that points at the staff either cascades (diagnostic passwords, sessions,
  // OTPs) or nulls out (orders, discount requests, fund requests, children).
  async hardDelete(staffId: bigint, actor: AuthActor): Promise<void> {
    await prisma.$transaction(async (tx) => {
      const staff = await tx.staffProfile.findUnique({ where: { id: staffId }, include: { user: { select: { id: true, email: true, role: true } } } });
      if (!staff) throw notFound("Staff member not found", "STAFF_NOT_FOUND");

      const children = await tx.staffProfile.count({ where: { OR: [{ parentRsmId: staffId }, { parentAsmId: staffId }] } });
      if (children) throw conflict("Reassign the staff reporting to this member before deleting", "STAFF_HAS_REPORTS");

      const activeDealers = await tx.dealerStaffAssignment.count({ where: { staffId, active: true } });
      if (activeDealers) throw conflict("Reassign this member's dealers before deleting", "STAFF_HAS_DEALERS");

      // Join rows are Restrict-guarded; only stale ones remain at this point.
      await tx.dealerStaffAssignment.deleteMany({ where: { staffId } });
      await tx.staffProfile.delete({ where: { id: staffId } });
      await tx.user.delete({ where: { id: staff.userId } });
      await audit(tx, actor, "ADMIN_STAFF_DELETED", { staffId: staffId.toString(), email: staff.user.email, role: staff.user.role }, {
        action: AUDIT_ACTION.DELETE,
        oldValues: { email: staff.user.email, role: staff.user.role },
      });
    });
  }

  async updateStatus(staffId: bigint, input: UpdateStaffStatusInput, actor: AuthActor): Promise<AdminStaffRecord> {
    return prisma.$transaction(async (tx) => {
      const staff = await tx.staffProfile.findFirst({ where: { id: staffId, user: { deletedAt: null } }, include: { user: true } });
      if (!staff) throw notFound("Staff member not found", "STAFF_NOT_FOUND");
      await applyUserStatus(tx, staff.userId, input.status);
      if (staff.user.role === "RSM" && input.status === "ACTIVE") await adoptFloatingStaff(tx, staff.id, staff.salesRegion);
      await audit(tx, actor, "ADMIN_STAFF_STATUS_CHANGED", { staffId: staffId.toString(), oldStatus: staff.user.status, newStatus: input.status, reason: input.reason }, {
        action: AUDIT_ACTION.STATUS_CHANGE,
        oldValues: { status: staff.user.status },
        newValues: { status: input.status, ...(input.reason ? { reason: input.reason } : {}) },
      });
      return tx.staffProfile.findUniqueOrThrow({ where: { id: staffId }, include });
    });
  }
}

export const adminStaffRepository = new PostgresAdminStaffRepository();
