import type { AdminListInput } from "@/server/admin/admin.types";
import type { SalesRegionCode } from "@/server/auth/sales-scope";

export type AdminAccountantListInput = AdminListInput;

export type AdminAccountantRecord = {
  id: bigint;
  userId: bigint;
  displayName: string;
  designation: string | null;
  taggedStaffIds: bigint[];
  regions: string[];
  user: { id: bigint; email: string; status: string; createdAt: Date };
};

export type AdminAccountantMutationInput = {
  name?: string;
  email?: string;
  password?: string;
  phone?: string;
  designation?: string;
  status?: "ACTIVE" | "INACTIVE" | "SUSPENDED";
  staffIds?: string[];
  regions?: SalesRegionCode[];
};
