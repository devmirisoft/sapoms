CREATE TABLE "temporary_ledger_bills" (
  "id" BIGSERIAL PRIMARY KEY,
  "dealer_id" BIGINT NOT NULL REFERENCES "dealer_profiles" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "request_key" UUID NOT NULL,
  "revision" INTEGER NOT NULL DEFAULT 1,
  "pdf_files" JSONB NOT NULL,
  "ledger_bill_id" BIGINT REFERENCES "ledger_bills" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL
);

CREATE UNIQUE INDEX "temporary_ledger_bills_ledger_bill_id_key" ON "temporary_ledger_bills" ("ledger_bill_id");
CREATE UNIQUE INDEX "temporary_ledger_bills_dealer_id_request_key_key" ON "temporary_ledger_bills" ("dealer_id", "request_key");
CREATE INDEX "temporary_ledger_bills_dealer_id_ledger_bill_id_idx" ON "temporary_ledger_bills" ("dealer_id", "ledger_bill_id");

CREATE TABLE "temporary_ledger_bill_items" (
  "temporary_bill_id" BIGINT NOT NULL REFERENCES "temporary_ledger_bills" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "variant_id" BIGINT NOT NULL,
  "product_name" TEXT NOT NULL,
  "catalogue_number" TEXT NOT NULL,
  "pack_size" INTEGER NOT NULL CHECK ("pack_size" > 0),
  "quantity_packs" INTEGER NOT NULL CHECK ("quantity_packs" > 0),
  PRIMARY KEY ("temporary_bill_id", "variant_id")
);
