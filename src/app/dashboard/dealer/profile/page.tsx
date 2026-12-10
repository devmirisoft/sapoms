"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Mail, Phone, Save, Upload, Users } from "lucide-react";
import { staffRoleBadge } from "@/lib/staffRoleLabel";
import { showToast } from "@/components/ui/toast";
import { normalizePhone, phoneInput, phoneInputProps } from "@/lib/fieldRules";
import { getCurrentUser, refreshCurrentUser } from "@/lib/currentUser";

type DealerSession = {
  Dealer_Id?: string;
  Dealer_Name?: string;
  Dealer_Email?: string;
  Dealer_Number?: string;
  Dealer_City?: string;
  Dealer_Address?: string;
  Dealer_Pincode?: string;
  Dealer_Image?: string;
  image?: string;
  name?: string;
  email?: string;
};

type DealerContact = {
  id: string;
  name: string;
  email: string;
  phone: string;
  designation: string;
  role: string;
  roleKey: string;
  roleLabel: string;
  salesRegion: string;
};

function readDealerSession(): DealerSession | null {
  return getCurrentUser() as DealerSession | null;
}

const MIN_PASSWORD_LENGTH = 10;

// A photo or scan of a signature as a small PNG data URL: scaled to fit 600x200 and its
// light paper background made transparent, so it sits cleanly on documents and stays under
// the server's 300 KB cap. ponytail: fixed brightness cutoff; add a slider if dim photos lose ink.
async function signatureFromFile(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 600 / bitmap.width, 200 / bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext("2d")!;
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = pixels.data;
  for (let i = 0; i < d.length; i += 4) {
    if (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] > 170) d[i + 3] = 0;
  }
  ctx.putImageData(pixels, 0, 0);
  return canvas.toDataURL("image/png");
}

function ChangePasswordSection() {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [isSaving, setIsSaving] = useState(false);

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      showToast("error", `Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
      return;
    }
    if (newPassword !== confirmPassword) {
      showToast("error", "Passwords do not match");
      return;
    }

    setIsSaving(true);
    try {
      const response = await fetch("/api/dealer/password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      const payload = await response.json().catch(() => null);
      if (!response.ok || !payload?.success) throw new Error(payload?.msg || payload?.message || "Update failed");
      // The change bumps tokenVersion, so refresh before the stale access token 401s.
      await fetch("/api/auth/refresh", { method: "POST", credentials: "include" }).catch(() => undefined);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      showToast("success", "Password updated");
    } catch (error) {
      showToast("error", error instanceof Error ? error.message : "Failed to update password");
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <form onSubmit={handleSubmit} className="rounded-xl border border-gray-200 bg-white p-6 shadow-sm">
      <h2 className="mb-5 border-b border-gray-100 pb-3 text-sm font-semibold uppercase tracking-wide text-gray-700">
        Change Password
      </h2>
      <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
        <Field label="Current Password" value={currentPassword} onChange={setCurrentPassword} type="password" />
        <Field label="New Password" value={newPassword} onChange={setNewPassword} type="password" />
        <Field label="Confirm New Password" value={confirmPassword} onChange={setConfirmPassword} type="password" />
      </div>
      <p className="mt-3 text-xs text-gray-500">At least {MIN_PASSWORD_LENGTH} characters. Your other devices will be signed out.</p>
      <div className="mt-5 flex justify-end">
        <button
          type="submit"
          disabled={isSaving}
          className="inline-flex items-center gap-2 rounded-lg bg-brand-600 px-6 py-2.5 text-sm font-medium text-white transition hover:bg-brand-500 disabled:cursor-not-allowed disabled:opacity-60"
        >
          <Save className="h-4 w-4" />
          {isSaving ? "Updating..." : "Update Password"}
        </button>
      </div>
    </form>
  );
}

function Field({
  label,
  value,
  onChange,
  type = "text",
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <label className="text-xs font-medium uppercase tracking-wide text-gray-600">
        {label}
        <span className="ml-0.5 text-orange-500">*</span>
      </label>
      <input
        required
        {...(type === "tel" ? phoneInputProps : { type })}
        value={value}
        onChange={(event) => onChange(type === "tel" ? phoneInput(event.target.value) : event.target.value)}
        className="rounded-lg border border-gray-200 bg-white px-3 py-2.5 text-sm text-gray-900 placeholder-gray-400 transition focus:border-transparent focus:outline-none focus:ring-2 focus:ring-brand-500"
      />
    </div>
  );
}

export default function DealerProfilePage() {
  const router = useRouter();
  const [dealerId, setDealerId] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [number, setNumber] = useState("");
  const [city, setCity] = useState("");
  const [address, setAddress] = useState("");
  const [pincode, setPincode] = useState("");
  const [image, setImage] = useState<File | null>(null);
  const [signature, setSignature] = useState("");
  const [signatureChanged, setSignatureChanged] = useState(false);
  const [contacts, setContacts] = useState<DealerContact[]>([]);

  useEffect(() => {
    const session = readDealerSession();
    const id = String(session?.Dealer_Id || "");
    if (!id) {
      router.push("/auth/login");
      return;
    }
    setDealerId(id);

    const loadDealer = async () => {
      setIsLoading(true);
      try {
        const response = await fetch("/api/dealer/profile", { cache: "no-store" });
        const json = await response.json();
        const data = json.data || session || {};
        setName(data.Dealer_Name || "");
        setEmail(data.Dealer_Email || "");
        setNumber(normalizePhone(data.Dealer_Number));
        setCity(data.Dealer_City || "");
        setAddress(data.Dealer_Address || "");
        setPincode(data.Dealer_Pincode || "");
        setSignature(data.Dealer_Signature || "");
        // Assigned staff first, then the ASM and RSM they roll up to; the API
        // already excludes anyone listed twice across those three fields.
        const team: DealerContact[] = [
          ...(Array.isArray(data.assignedStaff) ? data.assignedStaff : []),
          ...(data.asm ? [data.asm] : []),
          ...(data.rsm ? [data.rsm] : []),
        ];
        const seen = new Set<string>();
        setContacts(team.filter((entry) => entry?.id && !seen.has(entry.id) && seen.add(entry.id)));
      } catch {
        showToast("error", "Failed to load dealer profile");
      } finally {
        setIsLoading(false);
      }
    };

    loadDealer();
  }, [router]);


  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!dealerId) return;

    setIsSaving(true);
    try {
      const response = await fetch("/api/dealer/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          Dealer_Name: name, Dealer_Email: email, Dealer_Number: number, Dealer_City: city, Dealer_Address: address, Dealer_Pincode: pincode,
          ...(signatureChanged ? { Dealer_Signature: signature } : {}),
        }),
      });
      const payload = await response.json();
      if (!response.ok || !payload.success) throw new Error(payload.message || "Update failed");
      void refreshCurrentUser();
      showToast("success", payload?.msg || "Dealer profile updated");
      setTimeout(() => window.location.reload(), 700);
    } catch (error) {
      showToast("error", error instanceof Error && error.message !== "Update failed" ? error.message : "Failed to update dealer profile");
    } finally {
      setIsSaving(false);
    }
  };

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-gray-100">
        <div className="flex flex-col items-center gap-3">
          <div className="h-8 w-8 animate-spin rounded-full border-2 border-brand-600 border-t-transparent" />
          <p className="text-sm text-gray-500">Loading dealer profile...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-100 p-6">

      <div className="mx-auto max-w-[1840px]">
        <div className="mb-8">
          <h1 className="text-3xl font-bold text-gray-900">Dealer Profile</h1>
          <p className="mt-1 text-sm text-gray-500">Update your dealer account and contact details</p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-6">
          <section className="rounded-xl border border-gray-200 bg-white p-6 shadow-sm">
            <h2 className="mb-5 border-b border-gray-100 pb-3 text-sm font-semibold uppercase tracking-wide text-gray-700">
              Dealer Details
            </h2>
            <div className="grid grid-cols-1 gap-5 md:grid-cols-2">
              <Field label="Name" value={name} onChange={setName} />
              <Field label="Email" value={email} onChange={setEmail} type="email" />
              <Field label="WhatsApp Number" value={number} onChange={setNumber} type="tel" />
              <Field label="City" value={city} onChange={setCity} />
              <Field label="Address" value={address} onChange={setAddress} />
              <Field label="Pin Code" value={pincode} onChange={setPincode} type="number" />
            </div>
          </section>

          <section className="rounded-xl border border-gray-200 bg-white p-6 shadow-sm">
            <h2 className="mb-5 flex items-center gap-2 border-b border-gray-100 pb-3 text-sm font-semibold uppercase tracking-wide text-gray-700">
              <Users className="h-4 w-4 text-gray-400" />
              Your Sales Team
            </h2>
            {contacts.length === 0 ? (
              <p className="text-sm text-gray-500">No staff has been assigned to your account yet.</p>
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
                {contacts.map((contact) => {
                  const badge = staffRoleBadge(contact);
                  return (
                    <div key={contact.id} className="rounded-lg border border-gray-200 bg-gray-50 p-4">
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="truncate text-sm font-semibold text-gray-900">{contact.name || "-"}</p>
                          {contact.designation && (
                            <p className="mt-0.5 truncate text-xs text-gray-500">{contact.designation}</p>
                          )}
                        </div>
                        <span className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium ${badge.bg} ${badge.text}`}>
                          {badge.label}
                        </span>
                      </div>
                      <div className="mt-3 space-y-1.5 text-xs text-gray-600">
                        {contact.email && (
                          <a href={`mailto:${contact.email}`} className="flex items-center gap-2 hover:text-brand-500">
                            <Mail className="h-3.5 w-3.5 shrink-0 text-gray-400" />
                            <span className="truncate">{contact.email}</span>
                          </a>
                        )}
                        {contact.phone && (
                          <a href={`tel:${contact.phone}`} className="flex items-center gap-2 hover:text-brand-500">
                            <Phone className="h-3.5 w-3.5 shrink-0 text-gray-400" />
                            <span className="truncate">{contact.phone}</span>
                          </a>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="rounded-xl border border-gray-200 bg-white p-6 shadow-sm">
            <h2 className="mb-5 border-b border-gray-100 pb-3 text-sm font-semibold uppercase tracking-wide text-gray-700">
              Profile Image
            </h2>
            <label className="flex cursor-pointer items-center justify-between gap-4 rounded-lg border border-dashed border-gray-300 bg-gray-50 px-4 py-4 text-sm text-gray-600 hover:border-brand-300 hover:bg-brand-50">
              <span className="flex items-center gap-2">
                <Upload className="h-4 w-4" />
                {image ? image.name : "Choose image"}
              </span>
              <input type="file" accept="image/*" className="hidden" onChange={(event) => setImage(event.target.files?.[0] || null)} />
            </label>
          </section>

          <section className="rounded-xl border border-gray-200 bg-white p-6 shadow-sm">
            <h2 className="mb-5 border-b border-gray-100 pb-3 text-sm font-semibold uppercase tracking-wide text-gray-700">
              Signature
            </h2>
            {signature && (
              <div className="mb-4 flex items-end justify-between gap-4 rounded-lg border border-gray-200 bg-white p-4">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={signature} alt="Your signature" className="max-h-24 max-w-full object-contain" />
                <button
                  type="button"
                  onClick={() => { setSignature(""); setSignatureChanged(true); }}
                  className="text-xs text-gray-500 underline hover:text-red-600"
                >
                  Remove
                </button>
              </div>
            )}
            <label className="flex cursor-pointer items-center justify-between gap-4 rounded-lg border border-dashed border-gray-300 bg-gray-50 px-4 py-4 text-sm text-gray-600 hover:border-brand-300 hover:bg-brand-50">
              <span className="flex items-center gap-2">
                <Upload className="h-4 w-4" />
                {signature ? "Replace signature" : "Upload signature"}
              </span>
              <span className="text-xs text-gray-400">Sign on white paper, then upload a photo or scan</span>
              <input
                type="file"
                accept="image/*"
                className="hidden"
                onChange={async (event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (!file) return;
                  try {
                    setSignature(await signatureFromFile(file));
                    setSignatureChanged(true);
                  } catch {
                    showToast("error", "Could not read that image");
                  }
                }}
              />
            </label>
            {signatureChanged && <p className="mt-2 text-xs text-gray-500">Click Save Changes to keep this signature.</p>}
          </section>

          <div className="flex justify-end gap-3 pb-6">
            <button
              type="submit"
              disabled={isSaving}
              className="inline-flex items-center gap-2 rounded-lg bg-brand-600 px-6 py-2.5 text-sm font-medium text-white transition hover:bg-brand-500 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <Save className="h-4 w-4" />
              {isSaving ? "Saving..." : "Save Changes"}
            </button>
          </div>
        </form>

        <div className="pb-6">
          <ChangePasswordSection />
        </div>
      </div>
    </div>
  );
}
