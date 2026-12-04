-- Accountant payment corrections that wait for Admin approval (task 9).
-- CreateEnum
CREATE TYPE "PaymentCorrectionStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateTable
CREATE TABLE "payment_correction_requests" (
    "id" BIGSERIAL NOT NULL,
    "dealer_id" BIGINT NOT NULL,
    "bill_id" BIGINT NOT NULL,
    "wallet_transaction_id" BIGINT NOT NULL,
    "status" "PaymentCorrectionStatus" NOT NULL DEFAULT 'PENDING',
    "old_amount_paise" BIGINT NOT NULL,
    "new_amount_paise" BIGINT NOT NULL,
    "old_payment_date" DATE,
    "new_payment_date" DATE NOT NULL,
    "old_mode" TEXT,
    "new_mode" TEXT NOT NULL,
    "old_reference" TEXT,
    "new_reference" TEXT,
    "reason" TEXT NOT NULL,
    "requested_by_user_id" BIGINT NOT NULL,
    "requested_by_name" TEXT NOT NULL,
    "reviewed_by_user_id" BIGINT,
    "reviewed_by_name" TEXT,
    "reviewed_at" TIMESTAMPTZ(6),
    "review_note" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "payment_correction_requests_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "payment_correction_requests_status_created_at_idx" ON "payment_correction_requests"("status", "created_at");

-- CreateIndex
CREATE INDEX "payment_correction_requests_wallet_transaction_id_idx" ON "payment_correction_requests"("wallet_transaction_id");

-- AddForeignKey
ALTER TABLE "payment_correction_requests" ADD CONSTRAINT "payment_correction_requests_dealer_id_fkey" FOREIGN KEY ("dealer_id") REFERENCES "dealer_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_correction_requests" ADD CONSTRAINT "payment_correction_requests_bill_id_fkey" FOREIGN KEY ("bill_id") REFERENCES "ledger_bills"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "payment_correction_requests" ADD CONSTRAINT "payment_correction_requests_wallet_transaction_id_fkey" FOREIGN KEY ("wallet_transaction_id") REFERENCES "wallet_transactions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

