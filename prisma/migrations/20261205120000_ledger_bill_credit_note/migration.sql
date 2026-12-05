ALTER TABLE "ledger_bills"
  ADD COLUMN "credit_note_paise" BIGINT NOT NULL DEFAULT 0,
  ADD COLUMN "credit_note_reason" TEXT;
