import { NextResponse } from "next/server";
import { dashboard } from "@/lib/console/feeds";
import { memberRoute, PRIVATE } from "@/lib/console/member";

export const GET = memberRoute(async () => NextResponse.json(await dashboard(), { headers: PRIVATE }));
