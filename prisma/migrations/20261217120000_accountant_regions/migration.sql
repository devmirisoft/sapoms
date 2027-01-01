-- AlterTable
ALTER TABLE "accountant_profiles" ADD COLUMN     "regions" "SalesRegion"[] DEFAULT ARRAY[]::"SalesRegion"[];
