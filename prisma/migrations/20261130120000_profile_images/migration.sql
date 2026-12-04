-- Profile pictures for staff and accountants (admins and dealers already have image_url).
ALTER TABLE "accountant_profiles" ADD COLUMN "image_url" TEXT;
ALTER TABLE "staff_profiles" ADD COLUMN "image_url" TEXT;
