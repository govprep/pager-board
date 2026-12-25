import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/access";
import { adminFailure, createMember, listMembers, memberIdOf, readMemberInput, adminError } from "@/lib/access-admin";

export const dynamic = "force-dynamic";

// GET /api/admin/members -> everyone, with their devices. `currentDeviceId` and
// `currentMemberId` are the caller's own, so the page can mark "this device".
export async function GET(req: Request) {
  const admin = await requireAdmin(req);
  if (typeof admin !== "string") return admin;
  try {
    const [members, currentMemberId] = await Promise.all([listMembers(req), memberIdOf(admin)]);
    return NextResponse.json({ members, currentDeviceId: admin, currentMemberId });
  } catch (error) {
    return adminFailure(error);
  }
}

// POST /api/admin/members { label, maxDevices? } -> the new person, code and link.
export async function POST(req: Request) {
  const admin = await requireAdmin(req);
  if (typeof admin !== "string") return admin;
  const input = await readMemberInput(req, ["label", "maxDevices"]);
  if (input instanceof NextResponse) return input;
  if (!input.label) return adminError(422, "Enter a name of up to 80 characters.");
  try {
    const member = await createMember(req, input.label, input.maxDevices ?? 3);
    console.log(`[admin] ${admin} added member ${member.id}`);
    return NextResponse.json({ member }, { status: 201 });
  } catch (error) {
    return adminFailure(error);
  }
}
