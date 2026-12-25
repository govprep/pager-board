import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/access";
import { supabase } from "@/lib/supabase";
import { adminError, adminFailure, isUuid, memberIdOf, readMemberInput, updateMember } from "@/lib/access-admin";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };
const NOT_FOUND = "That person no longer exists.";

// PATCH { label?, maxDevices?, revoked?, newCode?: true } -> the updated person.
export async function PATCH(req: Request, { params }: Context) {
  const admin = await requireAdmin(req);
  if (typeof admin !== "string") return admin;
  const { id } = await params;
  if (!isUuid(id)) return adminError(404, NOT_FOUND);
  const input = await readMemberInput(req, ["label", "maxDevices", "revoked", "newCode"]);
  if (input instanceof NextResponse) return input;
  if (!Object.keys(input).length) return adminError(422, "Nothing to change.");
  try {
    if (input.revoked && (await memberIdOf(admin)) === id.toLowerCase()) {
      return adminError(409, "You can't turn off your own access.");
    }
    const member = await updateMember(req, id, input);
    if (!member) return adminError(404, NOT_FOUND);
    console.log(`[admin] ${admin} changed ${Object.keys(input).join(", ")} of member ${id}`);
    return NextResponse.json({ member });
  } catch (error) {
    return adminFailure(error);
  }
}

// DELETE -> gone for good, with their devices, alerts and follows (by cascade).
export async function DELETE(req: Request, { params }: Context) {
  const admin = await requireAdmin(req);
  if (typeof admin !== "string") return admin;
  const { id } = await params;
  if (!isUuid(id)) return adminError(404, NOT_FOUND);
  try {
    if ((await memberIdOf(admin)) === id.toLowerCase()) return adminError(409, "You can't delete yourself.");
    const { data, error } = await supabase.from("members").delete().eq("id", id).select("id");
    if (error) throw error;
    if (!data.length) return adminError(404, NOT_FOUND);
    console.log(`[admin] ${admin} deleted member ${id}`);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return adminFailure(error);
  }
}
