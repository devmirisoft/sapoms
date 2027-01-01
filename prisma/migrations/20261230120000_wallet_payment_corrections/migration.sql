-- Corrections of an advance dealer's wallet payment have no bill.
ALTER TABLE "payment_correction_requests" ALTER COLUMN "bill_id" DROP NOT NULL;
