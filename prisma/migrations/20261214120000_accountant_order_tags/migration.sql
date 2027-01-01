-- AlterTable
ALTER TABLE "accountant_profiles" ADD COLUMN     "tagged_staff_ids" BIGINT[] DEFAULT ARRAY[]::BIGINT[],
ADD COLUMN     "warehouses" "Warehouse"[] DEFAULT ARRAY[]::"Warehouse"[];
