import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/access";
import { supabase } from "@/lib/supabase";
import { adminError, adminFailure, isUuid } from "@/lib/access-admin";

export const dynamic = "force-dynamic";

// DELETE /api/admin/devices/:id -> sign one device out, freeing its place. The row
// stays, as the record of it; the person can enrol again with their code.
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin(req);
  if (typeof admin !== "string") return admin;
  const { id } = await params;
  if (!isUuid(id)) return adminError(404, "That device no longer exists.");
  if (id.toLowerCase() === admin.toLowerCase()) {
    return adminError(409, "This is the device you're using. Sign out from the board instead.");
  }
  try {
    const { data, error } = await supabase.from("member_devices")
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", id).is("revoked_at", null).select("id");
    if (error) throw error;
    if (!data.length) return adminError(404, "That device is already signed out.");
    console.log(`[admin] ${admin} revoked device ${id}`);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return adminFailure(error);
  }
}
