-- Wrong passwords in a row, and when password login opens again (see postgres-auth.provider.ts).
ALTER TABLE "users" ADD COLUMN "failed_login_count" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "login_locked_until" TIMESTAMP(3);
