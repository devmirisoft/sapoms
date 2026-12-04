import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/server/db/prisma";
import { requireAuth, type AuthActor } from "@/server/auth/session";
import { cloudinary, destroyProfileImage, uploadImage } from "@/lib/cloudinary";

export const runtime = "nodejs";

function profileTable(actor: AuthActor) {
  switch (actor.role) {
    case "ADMIN":
    case "NSM":
      return prisma.adminProfile;
    case "ACCOUNTANT":
      return prisma.accountantProfile;
    case "STAFF":
    case "RSM":
    case "ASM":
      return prisma.staffProfile;
    case "DEALER":
      return prisma.dealerProfile;
    default:
      throw Object.assign(new Error("Forbidden"), { status: 403 });
  }
}

// Saves the new URL and returns the one it replaced.
async function saveImageUrl(actor: AuthActor, imageUrl: string) {
  // The four delegates share these two calls but not a TS type.
  const table = profileTable(actor) as unknown as typeof prisma.adminProfile;
  const where = { id: actor.profileId };
  const before = await table.findUnique({ where, select: { imageUrl: true } });
  await table.update({ where, data: { imageUrl } });
  return before?.imageUrl;
}

// Multipart upload of the signed-in user's own profile picture, for every role.
export async function POST(request: NextRequest) {
  let uploadedPublicId: string | null = null;
  try {
    const actor = await requireAuth();
    const file = (await request.formData()).get("image");
    if (!(file instanceof File)) throw Object.assign(new Error("Image file is required"), { status: 400 });
    const uploaded = await uploadImage(file, "sapoms/profile");
    uploadedPublicId = uploaded.public_id;
    const previous = await saveImageUrl(actor, uploaded.secure_url);
    uploadedPublicId = null; // saved: from here on the new file must survive any error
    await destroyProfileImage(previous);
    return NextResponse.json({ success: true, message: "Profile picture updated", data: { image: uploaded.secure_url } }, { headers: { "Cache-Control": "no-store" } });
  } catch (error: any) {
    if (uploadedPublicId) await cloudinary.uploader.destroy(uploadedPublicId).catch(() => undefined);
    console.error("[POST /api/profile/image]", error);
    const status = Number(error?.status) || (error?.message === "Unauthenticated" ? 401 : 500);
    return NextResponse.json({ success: false, message: status >= 500 ? "Profile picture could not be updated" : error.message }, { status });
  }
}
