ALTER TABLE "ledger_bills" ADD COLUMN "is_standalone" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "ledger_bills" ADD CONSTRAINT "ledger_bills_standalone_invoice_check"
  CHECK (NOT "is_standalone" OR (
    "order_id" IS NULL AND "order_number" = '' AND NULLIF(BTRIM("bill_number"), '') IS NOT NULL
  ));
